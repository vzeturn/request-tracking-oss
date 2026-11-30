import type { Env } from '../env';
import { TERMINAL_STATUSES, requestCode } from '../shared';
import type { Ctx } from './context';
import { createRequest } from './requests';
import { getSetting, setSetting } from './settings';

/**
 * RT-1304 (ADR 0149): once a Vietnam day the hub reads the session-log signals of the last 24 hours, groups them by
 * (kind, subject) and files one approved bug request on request-tracking for every group seen at least
 * `session_log_rt_threshold` times (default 3), so a repeated failure of the cloud sessions is fixed at its cause. A
 * cause with an open request (origin 'session-log', same origin_key) is not filed again.
 */

export const SESSION_LOG_ORIGIN = 'session-log';
export const THRESHOLD_SETTING = 'session_log_rt_threshold';
export const DEFAULT_RT_THRESHOLD = 3;
export const DAY_KEY = 'session_log_sweep_day';
const HUB_PROJECT = 'request-tracking';
const WINDOW_MS = 86_400_000;
const MAX_ROWS = 5000;
const MAX_DETAILS = 5;
const SWEEP_ACTOR = { kind: 'agent', id: 'hub:session-logs', name: 'Hub (nhật ký phiên)', source: 'mcp' } as const;

/** Bug requests carry no acceptance_criteria field: the criteria go into expected_behavior and the description. */
export const ACCEPTANCE = 'Tìm ra nguyên nhân; bản sửa đã triển khai; không có lần lặp lại mới trong 24 giờ.';

const vnDay = (now: number): string => new Date(now + 7 * 3_600_000).toISOString().slice(0, 10);

export interface SignalGroup {
  kind: string; subject: string; count: number; accounts: Record<string, number>; first: string; last: string; details: string[];
}
export interface SessionLogSweepReport { groups: number; filed: string[]; open: string[] }

export async function thresholdOf(env: Env): Promise<number> {
  const raw = Number(await getSetting(env, THRESHOLD_SETTING));
  return Number.isInteger(raw) && raw >= 1 && raw <= 1000 ? raw : DEFAULT_RT_THRESHOLD;
}

/** Signals of the last 24 hours grouped by (kind, subject), largest first. */
export async function signalGroups(env: Env, now: number): Promise<SignalGroup[]> {
  const since = new Date(now - WINDOW_MS).toISOString();
  const { results } = await env.DB.prepare(
    "SELECT l.id AS log_id, l.account, l.at, json_extract(s.value, '$.kind') AS kind, json_extract(s.value, '$.subject') AS subject, " +
    "json_extract(s.value, '$.detail') AS detail FROM session_logs l, json_each(l.signals) s WHERE l.at >= ? ORDER BY l.at LIMIT ?",
  ).bind(since, MAX_ROWS).all<{ log_id: number; account: string; at: string; kind: string; subject: string; detail: string | null }>();
  const groups = new Map<string, SignalGroup>();
  const seen = new Set<string>();
  for (const r of results) {
    const key = `${r.kind}\u0000${r.subject}`;
    // One session digest can carry a burst of identical signals: count it once (RT-1307).
    const once = `${key}\u0000${r.log_id}`;
    if (seen.has(once)) continue;
    seen.add(once);
    const g = groups.get(key) ?? { kind: r.kind, subject: r.subject, count: 0, accounts: {}, first: r.at, last: r.at, details: [] };
    g.count += 1;
    g.accounts[r.account] = (g.accounts[r.account] ?? 0) + 1;
    g.last = r.at;
    if (r.detail && g.details.length < MAX_DETAILS && !g.details.includes(r.detail)) g.details.push(r.detail);
    groups.set(key, g);
  }
  return [...groups.values()].sort((a, b) => b.count - a.count);
}

export const originKeyOf = (g: Pick<SignalGroup, 'kind' | 'subject'>): string => `session-log:${g.kind}:${g.subject}`.slice(0, 300);

async function openRequest(env: Env, key: string): Promise<number | null> {
  const marks = TERMINAL_STATUSES.map(() => '?').join(', ');
  const row = await env.DB.prepare(`SELECT id FROM requests WHERE origin = ? AND origin_key = ? AND status NOT IN (${marks}) ORDER BY id LIMIT 1`)
    .bind(SESSION_LOG_ORIGIN, key, ...TERMINAL_STATUSES).first<{ id: number }>();
  return row?.id ?? null;
}

export function describeGroup(g: SignalGroup): string {
  const accounts = Object.entries(g.accounts).map(([name, n]) => `${name} (${n})`).join(', ');
  return [
    `Nhật ký phiên cloud (RT-1304, ADR 0149) ghi ${g.count} lần tín hiệu \`${g.kind}\` với \`${g.subject}\` trong 24 giờ qua.`,
    '',
    `- Account: ${accounts}`,
    `- Lần đầu: ${g.first}; lần cuối: ${g.last}`,
    ...(g.details.length ? ['- Chi tiết (đã làm sạch):', ...g.details.map((d) => `  - ${d}`)] : []),
    '',
    'Tìm nguyên nhân gốc (luật auto mode, quyền, khoá, công cụ hay lỗi hub), sửa tận gốc và triển khai; xem routine_metrics.session_logs để theo dõi.',
    '',
    `**Tiêu chí nghiệm thu:** ${ACCEPTANCE}`,
  ].join('\n');
}

async function fileGroup(env: Env, g: SignalGroup): Promise<number> {
  const pending: Promise<unknown>[] = [];
  const ctx: Ctx = { env, actor: SWEEP_ACTOR, defer: (work) => { pending.push(work); } };
  const created = await createRequest(ctx, {
    project_id: HUB_PROJECT, type: 'bug', severity: 'major', priority: 'high',
    title: `Phiên cloud lỗi lặp lại: ${g.kind} ${g.subject}`.slice(0, 150),
    description: describeGroup(g),
    current_behavior: `Phiên cloud gặp ${g.kind} ${g.subject} ${g.count} lần trong 24 giờ; việc của mọi dự án bị chậm hoặc dừng.`.slice(0, 4900),
    expected_behavior: ACCEPTANCE,
  }, { origin: SESSION_LOG_ORIGIN, originKey: originKeyOf(g), approveNow: true });
  for (const outcome of await Promise.allSettled(pending)) {
    if (outcome.status === 'rejected') {
      console.error(JSON.stringify({ event: 'session_log_sweep_side_effect_failed', request: requestCode(created.id), error: String(outcome.reason).slice(0, 300) }));
    }
  }
  return created.id;
}

/** One pass: files a request for every group at or over the threshold without an open one. */
export async function sweepSessionLogs(env: Env, now = Date.now()): Promise<SessionLogSweepReport> {
  const threshold = await thresholdOf(env);
  const groups = (await signalGroups(env, now)).filter((g) => g.count >= threshold);
  const report: SessionLogSweepReport = { groups: groups.length, filed: [], open: [] };
  for (const g of groups) {
    const key = originKeyOf(g);
    const open = await openRequest(env, key);
    if (open !== null) { report.open.push(requestCode(open)); continue; }
    const id = await fileGroup(env, g);
    report.filed.push(requestCode(id));
    console.warn(JSON.stringify({ event: 'session_log_request_filed', request: requestCode(id), kind: g.kind, subject: g.subject, count: g.count }));
  }
  return report;
}

/** Cron job: once per Vietnam day. A failed pass gives the day back (the next tick retries) and rethrows. */
export async function runSessionLogSweep(env: Env, now = Date.now()): Promise<SessionLogSweepReport | null> {
  const day = vnDay(now);
  if ((await getSetting(env, DAY_KEY)) === day) return null;
  const at = new Date(now).toISOString();
  await setSetting(env, DAY_KEY, day, at);
  try {
    return await sweepSessionLogs(env, now);
  } catch (error) {
    await setSetting(env, DAY_KEY, '', at);
    console.error(JSON.stringify({ event: 'session_log_sweep_failed', error: String(error).slice(0, 300) }));
    throw error;
  }
}
