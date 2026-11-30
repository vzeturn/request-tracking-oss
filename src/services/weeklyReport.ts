import { z } from 'zod';
import { forbidden, csv, type Env } from '../env';
import { ask } from '../ai/healthCheck';
import { modelFor } from '../ai/models';
import type { OpsClient } from '../ai/opsAgent';
import { UNTRUSTED_RULE, untrusted } from '../ai/untrusted';
import { COUNTED_KINDS, TERMINAL_STATUSES, requestCode } from '../shared';
import { dailyBudget, recordUsage } from './aiusage';
import { ACCEPTOR, systemCtx } from './aiLoop';
import { autonomyMetrics } from './autonomyMetrics';
import { raiseOwnerAlert } from './ownerAlerts';
import { isIncident, sweepRequestValues, viNumber, viVnd } from './valueModel';
import { billedOrg } from '../deployment';
import { isStaff, type Ctx } from './context';
import { DAY, HOUR, weekStart, vnDate } from './performanceCalc';
import { isoWeekLabel } from './autonomyCalc';
import { getSetting, setSetting } from './settings';

/**
 * Weekly report (RT-0524, ADR 0098): once per ISO week, from Monday 08:00 Vietnam time, the hub writes the previous
 * week's report itself: cost (work logs), value (request_value) and autonomy (autonomyMetrics), for the owner (every
 * project) and for each partner organisation (its projects only). Every number is computed here and rendered by code in
 * a table; the AI writes only a narrative that may carry no digit at all, so it cannot invent a figure. No personal data:
 * titles only, masked; never descriptions, comments, requester or tenant names.
 */

export const REPORT_HOUR = 8;
export const TOP_ITEMS = 5;
export const MAX_ATTEMPTS = 3;
const DONE_KEY = 'weekly_report_done';
const ERROR_KEY = 'weekly_report_errors';
const ROWS_MAX = 2000;

export interface ReportWeek { label: string; from: string; to: string; due: boolean }

/** The week a run at `now` reports on: the last complete ISO week (Vietnam time); due from Monday REPORT_HOUR. */
export function reportWeek(now: number): ReportWeek {
  const current = weekStart(now);
  const from = current - 7 * DAY;
  return {
    label: isoWeekLabel(vnDate(from)), from: new Date(from).toISOString(), to: new Date(current).toISOString(),
    due: now >= current + REPORT_HOUR * HOUR,
  };
}

// ---------- personal data ----------

const EMAIL = /[\w.+-]+@[\w-]+(\.[\w-]+)+/g;
/** Vietnamese mobile and landline shapes, with spaces, dots or dashes between digits. */
const PHONE = /(?:\+?84|\b0)(?:[\s.-]?\d){8,10}\b/g;
const LONG_DIGITS = /\d{8,}/g;

/** E-mail addresses, phone numbers and long digit runs (ids of people, account numbers) are replaced by a tag. */
export function maskPii(text: string, names: readonly string[] = []): string {
  let out = text.replace(EMAIL, '[email]').replace(PHONE, '[sđt]').replace(LONG_DIGITS, '[số]');
  for (const name of names) {
    const clean = name.trim();
    if (clean.length >= 3) out = out.split(clean).join('[khách]');
  }
  return out;
}

// ---------- figures ----------

export interface TopItem { code: string; title: string; hours_saved: number; incidents_avoided: number; revenue_protected_vnd: number }
export interface WeeklyFigures {
  week: string; from: string; to: string;
  /** null = every project (owner); otherwise the partner organisation. */
  org: string | null;
  closed: number; accepted: number;
  value: { hours_saved: number; incidents_avoided: number; revenue_protected_vnd: number; estimated: number; incidents_fixed: number };
  top: TopItem[];
  /** null when the audience does not see costs (an organisation that is not billed through RT). */
  cost: { logged_vnd: number; ai_logged_vnd: number; ai_usage_usd: number | null } | null;
  autonomy: {
    closed: number; reopened: number; sent_back: number; reopen_rate: number | null;
    deliveries: number; ai_accepted: number; self_accept_rate: number | null; lead_time_median_hours: number | null;
  };
}

interface ClosedRow {
  id: number; title: string; type: string; priority: string; severity: string | null; status: string;
  tenant_name: string; requester_name: string;
  hours_saved: number | null; incidents_avoided: number | null; revenue_protected_vnd: number | null;
}

const TERMINAL_SQL = TERMINAL_STATUSES.map((s) => `'${s}'`).join(', ');
const round = (n: number, digits = 2): number => Math.round(n * 10 ** digits) / 10 ** digits;
const rate = (part: number, whole: number): number | null => (whole ? round(part / whole, 4) : null);

export async function gatherFigures(env: Env, week: Pick<ReportWeek, 'label' | 'from' | 'to'>, org: string | null): Promise<WeeklyFigures> {
  const db = env.DB;
  const { results: closed } = await db.prepare(
    `SELECT r.id, r.title, r.type, r.priority, r.severity, r.status, r.tenant_name, r.requester_name,
            v.hours_saved, v.incidents_avoided, v.revenue_protected_vnd
       FROM requests r JOIN projects p ON p.id = r.project_id LEFT JOIN request_value v ON v.request_id = r.id
      WHERE r.status IN (${TERMINAL_SQL}) AND r.closed_at >= ?1 AND r.closed_at < ?2 AND (?3 IS NULL OR p.org = ?3)
      ORDER BY r.id LIMIT ${ROWS_MAX}`,
  ).bind(week.from, week.to, org).all<ClosedRow>();
  const sum = (pick: (r: ClosedRow) => number | null): number => closed.reduce((s, r) => s + (pick(r) ?? 0), 0);
  const top = closed.filter((r) => (r.revenue_protected_vnd ?? 0) > 0 || (r.hours_saved ?? 0) > 0)
    .sort((a, b) => (b.revenue_protected_vnd ?? 0) - (a.revenue_protected_vnd ?? 0) || (b.hours_saved ?? 0) - (a.hours_saved ?? 0) || a.id - b.id)
    .slice(0, TOP_ITEMS)
    .map((r) => ({
      code: requestCode(r.id), title: maskPii(r.title, [r.tenant_name, r.requester_name]).slice(0, 120),
      hours_saved: r.hours_saved ?? 0, incidents_avoided: r.incidents_avoided ?? 0, revenue_protected_vnd: r.revenue_protected_vnd ?? 0,
    }));

  const counted = COUNTED_KINDS.map((k) => `'${k}'`).join(', ');
  const logs = await db.prepare(
    `SELECT COALESCE(SUM(CASE WHEN w.kind IN (${counted}) THEN w.amount_vnd ELSE 0 END), 0) AS logged_vnd,
            COALESCE(SUM(CASE WHEN w.kind = 'ai' THEN w.amount_vnd ELSE 0 END), 0) AS ai_logged_vnd
       FROM work_logs w JOIN projects p ON p.id = w.project_id
      WHERE w.created_at >= ?1 AND w.created_at < ?2 AND (?3 IS NULL OR p.org = ?3)`,
  ).bind(week.from, week.to, org).first<{ logged_vnd: number; ai_logged_vnd: number }>();
  const usage = org === null
    ? await db.prepare('SELECT COALESCE(SUM(cost_usd), 0) AS usd FROM ai_usage WHERE created_at >= ? AND created_at < ?')
      .bind(week.from, week.to).first<{ usd: number }>()
    : null;
  const seesCost = org === null || org === billedOrg(env);

  // The autonomy board's own numbers for that week (RT-0505); a partner's are summed over its projects.
  const board = await autonomyMetrics(systemCtx(env, ACCEPTOR), { weeks: 1, now: Date.parse(week.to) - 1 });
  const target = board.weeks[0];
  let metrics = target ? [target.all] : [];
  if (org !== null && target) {
    const { results } = await db.prepare('SELECT id FROM projects WHERE org = ?').bind(org).all<{ id: string }>();
    metrics = results.map((p) => target.byProject[p.id]).filter((m) => m !== undefined);
  }
  const total = (pick: (m: (typeof metrics)[number]) => number): number => metrics.reduce((s, m) => s + pick(m), 0);
  const rework = { closed: total((m) => m.rework.closed), reopened: total((m) => m.rework.reopened), sent_back: total((m) => m.rework.sent_back) };
  const deliveries = total((m) => m.self_accept.deliveries);
  const aiAccepted = total((m) => m.self_accept.ai_accepted);

  return {
    week: week.label, from: week.from, to: week.to, org,
    closed: closed.length, accepted: closed.filter((r) => r.status === 'accepted').length,
    value: {
      hours_saved: round(sum((r) => r.hours_saved)), incidents_avoided: round(sum((r) => r.incidents_avoided)),
      revenue_protected_vnd: sum((r) => r.revenue_protected_vnd), estimated: closed.filter((r) => r.hours_saved !== null).length,
      incidents_fixed: closed.filter((r) => r.status === 'accepted' && isIncident(r.type, r.priority, r.severity)).length,
    },
    top,
    cost: seesCost ? { logged_vnd: logs?.logged_vnd ?? 0, ai_logged_vnd: logs?.ai_logged_vnd ?? 0, ai_usage_usd: usage ? round(usage.usd, 4) : null } : null,
    autonomy: {
      ...rework, reopen_rate: rate(rework.reopened, rework.closed), deliveries, ai_accepted: aiAccepted,
      self_accept_rate: rate(aiAccepted, deliveries),
      lead_time_median_hours: org === null ? (target?.all.lead_time.median_hours ?? null) : null,
    },
  };
}

const pct = (r: number | null): string => (r === null ? 'chưa có' : `${viNumber(round(r * 100, 1))}%`);

/** The report's numbers, rendered by code: [label, value] rows, then the top items. */
export function figureRows(f: WeeklyFigures): [string, string][] {
  const rows: [string, string][] = [
    ['Yêu cầu đóng trong tuần', `${f.closed} (hoàn tất ${f.accepted})`],
    ['Có ước lượng giá trị', `${f.value.estimated}/${f.closed}`],
    ['Giờ tiết kiệm (ước lượng)', `${viNumber(f.value.hours_saved)} giờ`],
    ['Sự cố tránh được (ước lượng)', `${viNumber(f.value.incidents_avoided)} (lỗi mức sự cố đã xử lý: ${f.value.incidents_fixed})`],
    ['Doanh thu bảo vệ (ước lượng)', viVnd(f.value.revenue_protected_vnd)],
  ];
  if (f.cost) {
    rows.push(['Chi phí công đã ghi', viVnd(f.cost.logged_vnd)], ['Chi phí AI đã ghi theo yêu cầu', viVnd(f.cost.ai_logged_vnd)]);
    if (f.cost.ai_usage_usd !== null) rows.push(['AI của hub (đo theo lượt gọi)', `$${viNumber(f.cost.ai_usage_usd)}`]);
  } else {
    rows.push(['Chi phí', 'không hiển thị cho tổ chức không thanh toán qua Request Tracking']);
  }
  rows.push(
    ['Tỉ lệ mở lại', `${pct(f.autonomy.reopen_rate)} (${f.autonomy.reopened}/${f.autonomy.closed} việc hoàn tất)`],
    ['AI gửi trả trước nghiệm thu', String(f.autonomy.sent_back)],
    ['Tự nghiệm thu không cần người', `${pct(f.autonomy.self_accept_rate)} (${f.autonomy.ai_accepted}/${f.autonomy.deliveries} lượt bàn giao)`],
  );
  if (f.autonomy.lead_time_median_hours !== null) rows.push(['Thời gian hoàn tất (trung vị)', `${viNumber(f.autonomy.lead_time_median_hours)} giờ`]);
  for (const item of f.top) {
    rows.push([`${item.code} ${item.title}`, `${viNumber(item.hours_saved)} giờ · ${viNumber(item.incidents_avoided)} sự cố · ${viVnd(item.revenue_protected_vnd)}`]);
  }
  return rows;
}

// ---------- narrative ----------

/** The AI's text is kept only when it carries no digit (every number is in the table) and no address. */
export function acceptNarrative(text: string): string | null {
  const clean = text.trim();
  if (clean.length < 20 || clean.length > 1500 || /\d/.test(clean) || clean.includes('@')) return null;
  return clean;
}

export function templateNarrative(f: WeeklyFigures): string {
  const parts = ['Báo cáo tuần do hệ thống tự lập theo mẫu. Mọi con số ở bảng dưới được tính từ dữ liệu đã lưu, giá trị theo mô hình ước lượng công khai.'];
  if (f.closed === 0) parts.push('Tuần này không có yêu cầu nào đóng.');
  if (f.autonomy.reopen_rate !== null && f.autonomy.reopen_rate > 0.2) parts.push('Tỉ lệ mở lại cao hơn mức một phần năm: cần xem lại chất lượng bàn giao.');
  if (f.autonomy.self_accept_rate !== null && f.autonomy.self_accept_rate >= 0.5) parts.push('Phần lớn lượt bàn giao được tự nghiệm thu, không cần người.');
  return parts.join(' ');
}

const NarrativeSchema = z.object({
  narrative: z.string().describe('Nhận xét tuần bằng tiếng Việt, 3-5 câu, KHÔNG chứa bất kỳ chữ số nào.'),
});

const SYSTEM = [
  'Bạn viết phần nhận xét cho báo cáo tuần của Request Tracking, hub điều phối các phiên AI làm yêu cầu của nhiều dự án.',
  'Bạn nhận số liệu đã tính sẵn (chi phí, giá trị ước lượng, chỉ số tự hành). Bảng số liệu do hệ thống in riêng bên dưới,',
  'nên phần của bạn KHÔNG được chứa chữ số nào: chỉ nhận xét xu hướng, điểm tốt, điểm cần cải thiện bằng lời.',
  'Không bịa số, không nhắc tên người, địa chỉ e-mail, số điện thoại hay tên khách hàng. Trả lời bằng tiếng Việt.',
  UNTRUSTED_RULE,
].join(' ');

export function narrativePrompt(f: WeeklyFigures): string {
  const { top, ...rest } = f;
  return [
    `Báo cáo tuần ${f.week} cho ${f.org === null ? 'chủ dự án (mọi dự án)' : 'một tổ chức đối tác (chỉ dự án của họ)'}.`,
    'Số liệu (JSON):', JSON.stringify(rest),
    'Các việc mang lại giá trị nhất (mã và tiêu đề do đối tác viết):',
    untrusted('request_titles', top.map((t) => `${t.code} ${t.title}`).join('\n') || '(không có)'),
  ].join('\n');
}

async function writeNarrative(env: Env, f: WeeklyFigures, client: OpsClient | null, now: number): Promise<{ text: string; source: 'ai' | 'template' }> {
  if (!client || !(await dailyBudget(env, 'report', now)).ok) return { text: templateNarrative(f), source: 'template' };
  try {
    const answer = await ask(client, modelFor(env, 'weeklyReport'), SYSTEM, narrativePrompt(f), NarrativeSchema, 1_200);
    if (answer.usage) await recordUsage(env, 'report', answer.usage);
    const text = answer.value ? acceptNarrative(answer.value.narrative) : null;
    if (text) return { text, source: 'ai' };
    console.warn(JSON.stringify({ event: 'weekly_report_narrative_rejected', week: f.week, stop: answer.stop }));
  } catch (error) {
    console.error(JSON.stringify({ event: 'weekly_report_ai_failed', week: f.week, error: String(error) }));
  }
  return { text: templateNarrative(f), source: 'template' };
}

// ---------- delivery ----------

const escapeHtml = (text: string): string => text.replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);

export function reportText(f: WeeklyFigures, narrative: string, url: string): { subject: string; text: string; html: string } {
  const rows = figureRows(f);
  const subject = `Báo cáo tuần ${f.week} · Request Tracking`;
  const text = [narrative, '', ...rows.map(([k, v]) => `- ${k}: ${v}`), '', `Cách tính từng con số: ${url}`].join('\n');
  const html = `<p>${escapeHtml(narrative)}</p><table cellpadding="4" style="border-collapse:collapse">${
    rows.map(([k, v]) => `<tr><td>${escapeHtml(k)}</td><td><b>${escapeHtml(v)}</b></td></tr>`).join('')
  }</table><p><a href="${escapeHtml(url)}">Cách tính từng con số</a></p>`;
  return { subject, text, html };
}

async function mailTo(env: Env, to: string[], content: { subject: string; text: string; html: string }): Promise<number> {
  if (!env.EMAIL || !env.EMAIL_FROM) return 0;
  let ok = 0;
  let last: unknown = null;
  for (const [index, address] of to.entries()) {
    try {
      await env.EMAIL.send({ from: { email: env.EMAIL_FROM, name: 'Request Tracking' }, to: address, ...content });
      ok += 1;
    } catch (error) {
      last = error;
      // The address itself is personal data: only its position and domain are logged.
      console.warn(JSON.stringify({ event: 'weekly_report_mail_failed', recipient: index, domain: address.split('@')[1] ?? '', error: String(error).slice(0, 200) }));
    }
  }
  if (ok === 0 && last) throw last;
  return ok;
}

async function deliver(env: Env, audience: string, f: WeeklyFigures, narrative: string): Promise<string> {
  const url = `${env.PUBLIC_URL}/metrics?tab=value`;
  const content = reportText(f, narrative, url);
  if (audience === 'owner') {
    // Discord carries only decision cards since ADR 0116: the owner gets the e-mail plus a read-once info toast (ADR 0117).
    const via = (await mailTo(env, csv(env.OWNER_EMAILS), content)) > 0 ? 'email' : 'stored';
    await raiseOwnerAlert(env, {
      playbook: 'hub_notice',
      title: `Báo cáo tuần ${f.week} đã sẵn sàng`,
      detail: `Xem trên tab Chỉ số → Giá trị: ${url}`,
      dedupe: `weekly_report:${f.week}`,
    });
    return via;
  }
  const { results } = await env.DB.prepare(
    "SELECT email FROM users WHERE role = 'partner' AND active = 1 AND test_account = 0 AND org = ? ORDER BY email",
  ).bind(f.org).all<{ email: string }>();
  return (await mailTo(env, results.map((r) => r.email), content)) > 0 ? 'email' : 'stored';
}

interface ReportRow { id: number; attempts: number; sent_at: string | null; figures: string; narrative: string }

export interface WeeklyRun { week: string; built: number; sent: number; failed: number }

/**
 * Cron entry. Idempotent per ISO week and audience: the report is written once (unique key), sent once (sent_at), and a
 * failed send is retried on later runs, at most MAX_ATTEMPTS times, without calling the AI again.
 */
export async function runWeeklyReport(env: Env, now: number, client: OpsClient | null): Promise<WeeklyRun> {
  const week = reportWeek(now);
  const out: WeeklyRun = { week: week.label, built: 0, sent: 0, failed: 0 };
  if (!week.due || (await getSetting(env, DONE_KEY)) === week.label) return out;
  const { results: orgs } = await env.DB.prepare(
    `SELECT DISTINCT u.org FROM users u JOIN projects p ON p.org = u.org AND p.active = 1
      WHERE u.role = 'partner' AND u.active = 1 AND u.test_account = 0 AND u.org <> '' ORDER BY u.org`,
  ).all<{ org: string }>();
  const audiences: { audience: string; org: string | null }[] = [{ audience: 'owner', org: null }, ...orgs.map((o) => ({ audience: `org:${o.org}`, org: o.org }))];
  let finished = 0;
  let swept = false;
  const gaveUp: string[] = [];
  for (const { audience, org } of audiences) {
    // Failures before a row exists (figures, AI, insert) are counted per week and audience, so a broken build stops
    // after MAX_ATTEMPTS runs instead of re-running on every tick for the rest of the week.
    const errorKey = `${ERROR_KEY}:${week.label}:${audience}`;
    const buildErrors = Number(await getSetting(env, errorKey)) || 0;
    if (buildErrors >= MAX_ATTEMPTS) { finished += 1; continue; }
    try {
      const select = env.DB.prepare('SELECT id, attempts, sent_at, figures, narrative FROM weekly_reports WHERE week = ? AND audience = ?').bind(week.label, audience);
      let row = await select.first<ReportRow>();
      if (!row) {
        // Backfill once, only when a report is about to be built, so every request closed in the week carries its value (V1).
        if (!swept) { await sweepRequestValues(env, now, ROWS_MAX); swept = true; }
        const figures = await gatherFigures(env, week, org);
        const narrative = await writeNarrative(env, figures, client, now);
        await env.DB.prepare(
          `INSERT INTO weekly_reports (week, audience, org, figures, narrative, prose_source, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (week, audience) DO NOTHING`,
        ).bind(week.label, audience, org ?? '', JSON.stringify(figures), narrative.text, narrative.source, new Date(now).toISOString()).run();
        out.built += 1;
        row = await select.first<ReportRow>();
      }
      if (!row) continue;
      if (row.sent_at || row.attempts >= MAX_ATTEMPTS) { finished += 1; continue; }
      // Claimed by the attempt counter: an overlapping run that read the same count changes nothing and sends nothing.
      const claim = await env.DB.prepare('UPDATE weekly_reports SET attempts = attempts + 1 WHERE id = ? AND attempts = ? AND sent_at IS NULL')
        .bind(row.id, row.attempts).run();
      if ((claim.meta.changes ?? 0) === 0) continue;
      try {
        const via = await deliver(env, audience, JSON.parse(row.figures) as WeeklyFigures, row.narrative);
        await env.DB.prepare("UPDATE weekly_reports SET sent_at = ?, sent_via = ?, last_error = '' WHERE id = ?").bind(new Date(now).toISOString(), via, row.id).run();
        out.sent += 1;
        finished += 1;
      } catch (error) {
        out.failed += 1;
        if (row.attempts + 1 >= MAX_ATTEMPTS) {
          finished += 1;
          gaveUp.push(audience);
          console.warn(JSON.stringify({ event: 'weekly_report_gave_up', week: week.label, audience, attempts: row.attempts + 1 }));
        }
        await env.DB.prepare('UPDATE weekly_reports SET last_error = ? WHERE id = ?').bind(String(error).slice(0, 300), row.id).run();
        console.error(JSON.stringify({ event: 'weekly_report_send_failed', week: week.label, audience, error: String(error) }));
      }
    } catch (error) {
      out.failed += 1;
      await setSetting(env, errorKey, String(buildErrors + 1), new Date(now).toISOString());
      if (buildErrors + 1 >= MAX_ATTEMPTS) { finished += 1; gaveUp.push(audience); }
      console.error(JSON.stringify({ event: 'weekly_report_failed', week: week.label, audience, error: String(error) }));
    }
  }
  if (finished === audiences.length) await setSetting(env, DONE_KEY, week.label, new Date(now).toISOString());
  console.info(JSON.stringify({ event: 'weekly_report', ...out }));
  // Giving up is a job failure, so the health check raises it (ops.ts recordJobFailures) instead of a log line only.
  if (gaveUp.length > 0) throw new Error(`weekly report ${week.label} gave up after ${MAX_ATTEMPTS} attempts: ${gaveUp.join(', ')}`);
  return out;
}

// ---------- reading ----------

export interface WeeklyReportView {
  id: number; week: string; audience: string; org: string; figures: WeeklyFigures; narrative: string;
  prose_source: string; created_at: string; sent_at: string | null; sent_via: string; rows: [string, string][];
}

/** The owner and the agent see every report; anyone else only their organisation's. Newest first. */
export async function listWeeklyReports(ctx: Ctx, limit = 12): Promise<WeeklyReportView[]> {
  if (ctx.actor.scope !== undefined) throw forbidden();
  const org = isStaff(ctx) ? null : ctx.actor.org;
  if (!isStaff(ctx) && !org) throw forbidden();
  const { results } = await ctx.env.DB.prepare(
    `SELECT id, week, audience, org, figures, narrative, prose_source, created_at, sent_at, sent_via FROM weekly_reports
      WHERE (?1 IS NULL OR audience = 'org:' || ?1) ORDER BY week DESC, audience = 'owner' DESC, audience LIMIT ?2`,
  ).bind(org, Math.min(52, Math.max(1, limit))).all<Omit<WeeklyReportView, 'figures' | 'rows'> & { figures: string }>();
  return results.map((r) => {
    const figures = JSON.parse(r.figures) as WeeklyFigures;
    return { ...r, figures, rows: figureRows(figures) };
  });
}

export interface ValueView {
  id: number; code: string; title: string; status: string; closed_at: string; hours_saved: number; incidents_avoided: number;
  revenue_protected_vnd: number; method: string; model_version: number;
}

/** The latest closed requests with their value and calculation (V1), scoped like the reports. */
export async function recentValues(ctx: Ctx, limit = 50): Promise<ValueView[]> {
  if (ctx.actor.scope !== undefined) throw forbidden();
  const org = isStaff(ctx) ? null : ctx.actor.org;
  if (!isStaff(ctx) && !org) throw forbidden();
  const { results } = await ctx.env.DB.prepare(
    `SELECT r.id, r.title, r.status, r.closed_at, r.tenant_name, r.requester_name, v.hours_saved, v.incidents_avoided,
            v.revenue_protected_vnd, v.method, v.model_version
       FROM request_value v JOIN requests r ON r.id = v.request_id JOIN projects p ON p.id = r.project_id
      WHERE (?1 IS NULL OR p.org = ?1) ORDER BY r.closed_at DESC, r.id DESC LIMIT ?2`,
  ).bind(org, Math.min(200, Math.max(1, limit))).all<ValueView & { tenant_name: string; requester_name: string }>();
  return results.map(({ tenant_name, requester_name, ...rest }) => ({
    ...rest, code: requestCode(rest.id), title: maskPii(rest.title, [tenant_name, requester_name]), closed_at: rest.closed_at ?? '',
  }));
}
