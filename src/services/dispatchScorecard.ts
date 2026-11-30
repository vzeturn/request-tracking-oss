import type { Env } from '../env';
import { activeExperiments } from './tuningExperiments';
import { windowMetrics } from './tuningMetrics';
import { reportWeek } from './weeklyReport';

/**
 * Weekly self-assessment of the dispatch against the nine 5-star criteria (RT-1049, ADR 0136). Each criterion is measured
 * from the hub's own data over the last complete ISO week; the result is stored once per week (`dispatch_scorecards`),
 * posted to the owner through the `post` callback (the Discord layer, injected by the cron) and read by get_dispatch_scorecard.
 */
export interface Criterion { key: string; label: string; target: string; value: number | null; unit: string; met: boolean | null }
export interface Scorecard { week: string; from: string; to: string; met: number; total: number; stars: number; criteria: Criterion[] }

const pct = (n: number, d: number): number | null => (d > 0 ? Math.round((n / d) * 1000) / 10 : null);
const OWNER_KINDS = ['answered', 'action:accept', 'action:reopen', 'action:approve', 'action:reject'];

const criterion = (key: string, label: string, target: string, unit: string, value: number | null, ok: (v: number) => boolean): Criterion =>
  ({ key, label, target, unit, value, met: value === null ? null : ok(value) });

export async function buildScorecard(env: Env, from: string, to: string, week: string, now: number): Promise<Scorecard> {
  const m = await windowMetrics(env, Date.parse(from), Date.parse(to));
  const [ledger, delivers, owner, active] = await Promise.all([
    env.DB.prepare(
      `SELECT SUM(outcome = 'returned') AS returned, SUM(outcome <> 'open') AS settled, SUM(outcome = 'delivered') AS delivered,
              SUM(outcome = 'delivered' AND rework = 0 AND failed_rounds = 0) AS first_ok
         FROM dispatch_outcomes WHERE granted_at >= ?1 AND granted_at < ?2`,
    ).bind(from, to).first<{ returned: number | null; settled: number | null; delivered: number | null; first_ok: number | null }>(),
    env.DB.prepare(
      `SELECT COUNT(*) AS total, SUM(detail LIKE '%đã tự kiểm tra%') AS selfchecked FROM events WHERE kind = 'action:deliver' AND created_at >= ?1 AND created_at < ?2`,
    ).bind(from, to).first<{ total: number; selfchecked: number | null }>(),
    env.DB.prepare(
      `SELECT COUNT(DISTINCT request_id) AS n FROM events WHERE actor_kind = 'owner' AND actor NOT LIKE 'Hệ thống%' AND created_at >= ?1 AND created_at < ?2
         AND kind IN (${OWNER_KINDS.map(() => '?').join(',')})`,
    ).bind(from, to, ...OWNER_KINDS).first<{ n: number }>(),
    activeExperiments(env),
  ]);
  const overdue = active.filter((e) => Date.parse(e.expires_at) + 2 * 3_600_000 < now).length;
  const settled = ledger?.settled ?? 0;
  const criteria: Criterion[] = [
    criterion('empty_sessions', 'Phiên rỗng', '< 10%', '%', m.empty_pct, (v) => v < 10),
    criterion('cost_per_request', 'Chi phí / yêu cầu nghiệm thu lần đầu', '< $1', 'USD', m.cost_per_first_accepted_usd, (v) => v < 1),
    criterion('rework', 'Rework', '< 4%', '%', m.rework_pct, (v) => v < 4),
    criterion('self_acceptance', 'Tự nghiệm thu', '≥ 95%', '%', pct(delivers?.selfchecked ?? 0, delivers?.total ?? 0), (v) => v >= 95),
    criterion('owner_touches', 'Chạm owner / tuần', '≤ 10', 'yêu cầu', owner?.n ?? 0, (v) => v <= 10),
    criterion('lead_p90', 'Lead time p90', '< 8 giờ', 'giờ', m.lead_p90_hours, (v) => v < 8),
    criterion('first_accepted', 'Nhận ngay lần đầu', '≥ 80%', '%', pct(ledger?.first_ok ?? 0, ledger?.delivered ?? 0), (v) => v >= 80),
    criterion('lost_handovers', 'Lượt giao bị mất giữa chừng', '< 5%', '%', pct(ledger?.returned ?? 0, settled), (v) => v < 5),
    criterion('loop_health', 'Vòng kín: thử nghiệm quá hạn chưa chốt', '= 0', 'thử nghiệm', overdue, (v) => v === 0),
  ];
  const met = criteria.filter((c) => c.met === true).length;
  return { week, from, to, met, total: criteria.length, stars: Math.round((1 + (4 * met) / criteria.length) * 10) / 10, criteria };
}

/** Plain-text summary for the owner (Vietnamese). */
export function scorecardText(s: Scorecard): string {
  const lines = s.criteria.map((c) => `${c.met === null ? '⚪' : c.met ? '✅' : '❌'} ${c.label}: ${c.value === null ? 'chưa đủ số đo' : `${c.value} ${c.unit}`} (đích ${c.target})`);
  return [`Tự đánh giá điều phối tuần ${s.week}: ${s.met}/${s.total} tiêu chí đạt, ≈ ${s.stars}★`, ...lines].join('\n');
}

export interface ScorecardRun { week: string; built: boolean; posted: boolean }

/** Cron: once per ISO week (from Monday 08:00 Vietnam time) builds the previous week's scorecard, stores it and posts it once. */
export async function runWeeklyScorecard(env: Env, now: number, post: (text: string) => Promise<void>): Promise<ScorecardRun> {
  const week = reportWeek(now);
  const out: ScorecardRun = { week: week.label, built: false, posted: false };
  if (!week.due) return out;
  let row = await env.DB.prepare('SELECT figures, posted_at FROM dispatch_scorecards WHERE week = ?').bind(week.label).first<{ figures: string; posted_at: string }>();
  if (!row) {
    const card = await buildScorecard(env, week.from, week.to, week.label, now);
    await env.DB.prepare('INSERT INTO dispatch_scorecards (week, created_at, met, total, figures) VALUES (?, ?, ?, ?, ?) ON CONFLICT (week) DO NOTHING')
      .bind(week.label, new Date(now).toISOString(), card.met, card.total, JSON.stringify(card)).run();
    out.built = true;
    row = { figures: JSON.stringify(card), posted_at: '' };
  }
  if (row.posted_at) return out;
  await post(scorecardText(JSON.parse(row.figures) as Scorecard));
  await env.DB.prepare("UPDATE dispatch_scorecards SET posted_at = ? WHERE week = ? AND posted_at = ''").bind(new Date(now).toISOString(), week.label).run();
  out.posted = true;
  return out;
}

/** The stored scorecards, newest first; `live` builds the running week now (not stored). */
export async function listScorecards(env: Env, limit = 8): Promise<Scorecard[]> {
  const { results } = await env.DB.prepare('SELECT figures FROM dispatch_scorecards ORDER BY week DESC LIMIT ?').bind(Math.min(52, Math.max(1, limit))).all<{ figures: string }>();
  return results.map((r) => JSON.parse(r.figures) as Scorecard);
}
