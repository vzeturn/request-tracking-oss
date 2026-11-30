import type { Env } from '../env';
import { requestCode } from '../shared';
import { getSetting } from './settings';

/**
 * The AI that coding sessions used, measured from Claude Code transcripts (RT-0391, ADR 0066) and priced with the
 * owner's rule (2026-11-18): API list price × max(plan share, minimum factor), never above list price, capped per
 * project and month at one Ultra plan. Plan share = the plan price ÷ the month's total list price. The card fee is
 * folded into the USD→VND rate. Each value comes from the latest statement, else an owner setting, else a default; the
 * result says which. It is shown beside the logged cost and never added to it: requests also log `ai` work, and the
 * owner decides later which of the two bills.
 */
export const DEFAULT_AI_MIN_LIST_FACTOR = 0.3;
export const DEFAULT_AI_PLAN_CAP_USD = 200;
export const SETTING_KEYS = { usd_vnd: 'cost_usd_vnd', min_factor: 'cost_ai_min_list_factor', cap_usd: 'cost_ai_plan_cap_usd' } as const;

export interface Valued { value: number; from: string }
export interface MeasuredAi {
  total_vnd: number;
  by_org: Record<string, number>;
  by_project: Record<string, number>;
  /**
   * Per request code (RT-0605): a tied session's share of its project's priced amount, split evenly over the requests
   * in ai_session_requests. Sessions without attribution stay project-level only, so the sum is at most total_vnd.
   */
  by_request: Record<string, number>;
  list_usd: number;
  factor: number;
  rows: number;
  usd_vnd: Valued | null;
  ai_min_list_factor: Valued;
  ai_plan_cap_usd: Valued;
  defaults_used: string[];
  note: string;
}
export interface SessionSum { project_id: string; org: string; usd: number; rows: number }
/** One session's list price within one project, once per request it is tied to (ai_session_requests). */
export interface SessionRequest { session_id: string; project_id: string; usd: number; request_id: number }

const positive = (value: unknown): number | null => (Number.isFinite(Number(value)) && Number(value) > 0 ? Number(value) : null);

function pick(statementValue: unknown, statementMonth: string | null, setting: string, fallback: number | null): Valued | null {
  const fromStatement = positive(statementValue);
  if (fromStatement !== null) return { value: fromStatement, from: `statement ${statementMonth}` };
  const fromSetting = positive(setting);
  if (fromSetting !== null) return { value: fromSetting, from: 'setting' };
  return fallback === null ? null : { value: fallback, from: 'default' };
}

const round6 = (n: number): number => Math.round(n * 1e6) / 1e6;

/**
 * Splits the priced amount of tied sessions over their requests. A session's part of a project is that project's
 * priced amount × the session's share of the project's list price (so the plan factor and the per-project cap apply as
 * they did to the project), divided evenly over the session's requests and rounded down: the sum never exceeds the total.
 */
export function splitByRequest(byProject: Record<string, number>, sums: SessionSum[], ties: SessionRequest[]): Record<string, number> {
  const projectUsd = new Map(sums.map((s) => [s.project_id, s.usd]));
  const requestsOf = new Map<string, Set<number>>();
  for (const t of ties) requestsOf.set(t.session_id, (requestsOf.get(t.session_id) ?? new Set()).add(t.request_id));
  const exact = new Map<number, number>();
  for (const t of ties) {
    const usd = projectUsd.get(t.project_id) ?? 0;
    if (usd <= 0) continue;
    const part = ((byProject[t.project_id] ?? 0) * Math.min(1, t.usd / usd)) / requestsOf.get(t.session_id)!.size; // set above for every tie
    exact.set(t.request_id, (exact.get(t.request_id) ?? 0) + part);
  }
  return Object.fromEntries([...exact.entries()].sort(([a], [b]) => a - b).map(([id, vnd]) => [requestCode(id), Math.floor(vnd)]));
}

/** Prices per-project list-price sums with the plan rule; with no exchange rate nothing is priced (never invented). */
export function priceMeasured(
  sums: SessionSum[], statement: { month: string; usd_vnd?: unknown; assumptions?: Record<string, unknown> } | null,
  settings: { usd_vnd: string; min_factor: string; cap_usd: string }, ties: SessionRequest[] = [],
): MeasuredAi {
  const month = statement?.month ?? null;
  const fx = pick(statement?.usd_vnd, month, settings.usd_vnd, null);
  const minFactor = pick(statement?.assumptions?.ai_min_list_factor, month, settings.min_factor, DEFAULT_AI_MIN_LIST_FACTOR)!;
  const cap = pick(statement?.assumptions?.ai_plan_cap_usd, month, settings.cap_usd, DEFAULT_AI_PLAN_CAP_USD)!;
  const listUsd = sums.reduce((t, s) => t + s.usd, 0);
  const factor = listUsd > 0 ? Math.min(1, Math.max(cap.value / listUsd, minFactor.value)) : 0;
  const byOrg: Record<string, number> = {};
  const byProject: Record<string, number> = {};
  let total = 0;
  for (const s of sums) {
    const vnd = fx ? Math.round(Math.min(s.usd * factor, cap.value) * fx.value) : 0;
    byProject[s.project_id] = vnd;
    byOrg[s.org] = (byOrg[s.org] ?? 0) + vnd;
    total += vnd;
  }
  const defaults = ([['ai_min_list_factor', minFactor], ['ai_plan_cap_usd', cap]] as const).filter(([, v]) => v.from === 'default').map(([k]) => k);
  return {
    total_vnd: total, by_org: byOrg, by_project: byProject, by_request: splitByRequest(byProject, sums, ties), list_usd: round6(listUsd), factor: round6(factor),
    rows: sums.reduce((t, s) => t + s.rows, 0), usd_vnd: fx, ai_min_list_factor: minFactor, ai_plan_cap_usd: cap,
    defaults_used: defaults,
    note: fx ? '' : 'Chưa có tỷ giá USD→VND (bảng tính hoặc cài đặt cost_usd_vnd): AI đo được chưa quy ra tiền.',
  };
}

/**
 * The month-to-date measured AI as of the start of window `slot` (YYYY-MM-DDTHH, Vietnam time): only 8-hour slots that
 * ended by then count, so a push for the slot still running waits for the next window.
 */
export async function measuredAi(
  env: Env, slot: string, month: string, from: { day: string; slot: number } = { day: '0000-00-00', slot: 0 },
): Promise<MeasuredAi> {
  const day = slot.slice(0, 10);
  const hour = Number(slot.slice(11, 13));
  // ?4/?5 (optional start): only slots at or after it count, so a frozen statement's own period is not counted twice.
  const window = 'u.day >= ?1 AND (u.day < ?2 OR (u.day = ?2 AND u.slot + 8 <= ?3)) AND (u.day > ?4 OR (u.day = ?4 AND u.slot >= ?5))';
  const [sums, ties, statementRow, usdVnd, minFactor, capUsd] = await Promise.all([
    env.DB.prepare(
      `SELECT COALESCE(u.project_id, '') AS project_id, COALESCE(p.org, '') AS org, SUM(u.list_cost_usd) AS usd, COUNT(*) AS rows
         FROM ai_session_usage u LEFT JOIN projects p ON p.id = u.project_id
        WHERE ${window}
        GROUP BY 1, 2 ORDER BY 1`,
    ).bind(`${month}-01`, day, hour, from.day, from.slot).all<SessionSum>(),
    // Sessions tied to requests (RT-0605): their list price per project, once per request.
    env.DB.prepare(
      `WITH s AS (SELECT u.session_id, COALESCE(u.project_id, '') AS project_id, SUM(u.list_cost_usd) AS usd
                    FROM ai_session_usage u WHERE ${window}
                     AND u.session_id IN (SELECT session_id FROM ai_session_requests) GROUP BY 1, 2)
       SELECT s.session_id, s.project_id, s.usd, a.request_id FROM s JOIN ai_session_requests a ON a.session_id = s.session_id
         JOIN requests r ON r.id = a.request_id
        -- A session's spend in one project is only split over requests of that project (RT-0605 review).
        WHERE s.project_id = '' OR r.project_id = s.project_id
        ORDER BY a.request_id, s.session_id`,
    ).bind(`${month}-01`, day, hour, from.day, from.slot).all<SessionRequest>(),
    env.DB.prepare('SELECT month, payload FROM cost_statements WHERE month <= ?1 ORDER BY month DESC LIMIT 1')
      .bind(month).first<{ month: string; payload: string }>(),
    getSetting(env, SETTING_KEYS.usd_vnd),
    getSetting(env, SETTING_KEYS.min_factor),
    getSetting(env, SETTING_KEYS.cap_usd),
  ]);
  let statement: { month: string; usd_vnd?: unknown; assumptions?: Record<string, unknown> } | null = null;
  if (statementRow) {
    try {
      const payload = JSON.parse(statementRow.payload) as { usd_vnd?: unknown; assumptions?: Record<string, unknown> };
      statement = { month: statementRow.month, usd_vnd: payload.usd_vnd, assumptions: payload.assumptions ?? {} };
    } catch (error) {
      // An unreadable statement must not stop the rollup; settings or defaults stand in and the trace says so.
      console.error(JSON.stringify({ at: 'measuredAi', month: statementRow.month, error: String(error) }));
    }
  }
  return priceMeasured(sums.results, statement, { usd_vnd: usdVnd, min_factor: minFactor, cap_usd: capUsd }, ties.results);
}

/** The latest 8-hour rollup of a month as a cost page shows it; `trace` (sources and counts) is for staff only. */
export interface LatestRun {
  slot: string; ran_at: string;
  /** Measured coding-session AI of the organisation the page shows (every organisation for staff). */
  ai_measured_vnd: number;
  trace: {
    work_logs: number; ai_rows: number; ai_list_usd: number; ai_factor: number; defaults_used: string[]; usd_vnd_from: string | null; note: string;
    /** Measured AI per request code (RT-0605); empty for runs before per-request attribution. */
    ai_by_request: Record<string, number>;
  } | null;
}

export async function latestRun(env: Env, month: string, org: string | null, staff: boolean): Promise<LatestRun | null> {
  const row = await env.DB.prepare('SELECT slot, ran_at, sources FROM cost_runs WHERE month = ?1 ORDER BY slot DESC LIMIT 1')
    .bind(month).first<{ slot: string; ran_at: string; sources: string }>();
  if (!row) return null;
  let sources: { work_logs?: number; ai_measured?: Partial<MeasuredAi> & { error?: string } } = {};
  try {
    sources = JSON.parse(row.sources || '{}') as typeof sources;
  } catch (error) {
    // A trail row that cannot be read still shows when the run happened; the cause goes to the log.
    console.error(JSON.stringify({ at: 'measuredAi.latestRun', slot: row.slot, error: String(error) }));
  }
  const ai = sources.ai_measured;
  return {
    slot: row.slot, ran_at: row.ran_at,
    ai_measured_vnd: ai ? (org === null ? (ai.total_vnd ?? 0) : (ai.by_org?.[org] ?? 0)) : 0,
    trace: staff ? {
      work_logs: sources.work_logs ?? 0, ai_rows: ai?.rows ?? 0, ai_list_usd: ai?.list_usd ?? 0, ai_factor: ai?.factor ?? 0,
      defaults_used: ai?.defaults_used ?? [], usd_vnd_from: ai?.usd_vnd?.from ?? null, note: ai?.error ? `Lỗi đo AI: ${ai.error}` : (ai?.note ?? ''),
      ai_by_request: ai?.by_request ?? {},
    } : null,
  };
}
