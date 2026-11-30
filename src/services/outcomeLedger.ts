import type { Env } from '../env';
import { requestCode } from '../shared';
import type { WorkRoute } from './workRouting';

/**
 * Outcome ledger (RT-1043, ADR 0131). Every hand-over of a request to a cloud session is a row in dispatch_outcomes with
 * the route it got and the account that took it; the row is settled when the session delivers or parks the request, and
 * sweeps close the ones nobody settled (the session never touched the request: `empty`; touched but lost: `returned`).
 * A later reopen marks the delivered row `rework`. The report groups by model, account and tier, so the router (and the
 * owner) can see which route delivers, what it costs and how often it comes back. Ledger writes never break the dispatch
 * or delivery they measure: failures are logged, not thrown.
 */
export type Outcome = 'open' | 'delivered' | 'waiting_owner' | 'parked' | 'empty' | 'returned';
/** Longer than the longest session (dispatch_tuning.session_max_minutes allows 240), so a live session is never closed under it. */
export const STALE_OPEN_MS = 5 * 3600_000;
/** A delivery counts as accepted only after this long without a reopen (the sweep flags rework later), so a fresh delivery is not yet a result. */
export const REWORK_GRACE_MS = 6 * 3600_000;
const COST_WINDOW_MS = 14 * 86_400_000;
const DAY_MS = 86_400_000;
/** Events left under this actor are the session's own (its cloud pass); nobody else's events show a session at work. */
const SESSION_ACTOR = 'AI (cloud)';

export interface OpenInput { request_id: number; project_id: string; account: string; session: string; route: WorkRoute }

/** Closes what is still open of the request (a new hand-over means the earlier session is gone) and opens a row. */
export async function openOutcome(env: Env, input: OpenInput, now: number): Promise<void> {
  try {
    await closeStale(env, now, input.request_id, 0);
    await env.DB.prepare(
      `INSERT INTO dispatch_outcomes (request_id, project_id, account, session, tier, model, effort, reviewer, granted_at, task_class)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, COALESCE((SELECT task_class FROM model_router_triage WHERE request_id = ?1), ''))`,
    ).bind(input.request_id, input.project_id, input.account, input.session, input.route.tier, input.route.model, input.route.effort,
      input.route.reviewer, new Date(now).toISOString()).run();
  } catch (error) {
    console.error(JSON.stringify({ event: 'outcome_open_failed', request_id: input.request_id, error: String(error) }));
  }
}

interface Handed { code: string; route: WorkRoute }
/**
 * Records the hand-overs of a dispatch answer: a batch (`items`, session 'lead') or a single request ('work', session
 * 'standby'). Any other answer (idle) hands nothing over. Called by the dispatch door, so the guarded dispatch modules stay untouched.
 */
export async function recordHandovers(env: Env, result: { state: string; [k: string]: unknown }, account: string, now: number): Promise<void> {
  const project = String(result.project_id ?? '');
  const handed: Array<[Handed, string]> = result.state === 'batch'
    ? ((result.items as Handed[] | undefined) ?? []).map((i): [Handed, string] => [i, 'lead'])
    : result.state === 'work' ? [[result as unknown as Handed, 'standby']] : [];
  for (const [item, session] of handed) {
    await openOutcome(env, { request_id: Number(item.code.replace(/\D/g, '')), project_id: project, account, session, route: item.route }, now);
  }
}

/** Settles the open row of a request with how the session left it. No open row: nothing to settle. */
export async function settleOutcome(env: Env, requestId: number, outcome: Exclude<Outcome, 'open'>, now: number): Promise<void> {
  try {
    const at = new Date(now).toISOString();
    await env.DB.prepare(
      `UPDATE dispatch_outcomes SET outcome = ?2, settled_at = ?3,
         minutes = MAX(0, CAST(ROUND((julianday(?3) - julianday(granted_at)) * 1440) AS INTEGER)),
         review_rounds = COALESCE((SELECT MAX(rounds) FROM request_reviews v WHERE v.request_id = ?1 AND v.created_at >= granted_at), 0),
         failed_rounds = (SELECT COUNT(*) FROM request_reviews v WHERE v.request_id = ?1 AND v.verdict = 'fail' AND v.created_at >= granted_at)
       WHERE id = (SELECT MAX(id) FROM dispatch_outcomes WHERE request_id = ?1 AND outcome = 'open')`,
    ).bind(requestId, outcome, at).run();
  } catch (error) {
    console.error(JSON.stringify({ event: 'outcome_settle_failed', request_id: requestId, error: String(error) }));
  }
}

/** Tools that park the request themselves (the session is told to stop after them, not to call set_waiting). */
export const PARKING_TOOLS = new Set(['request_capability', 'request_upgrade', 'request_imac_access']);
const DISPATCH_PARK = 'Phiên AI trên cloud đang làm';

/** Settles the open row from the request's wait after a tool parked it; the dispatch's own "working" park is not a result. */
export async function settleFromWait(env: Env, requestId: number, now: number): Promise<void> {
  try {
    const row = await env.DB.prepare('SELECT waiting_on, waiting_note FROM requests WHERE id = ?').bind(requestId).first<{ waiting_on: string; waiting_note: string }>();
    if (!row?.waiting_on || String(row.waiting_note ?? '').startsWith(DISPATCH_PARK)) return;
    await settleOutcome(env, requestId, row.waiting_on === 'owner' ? 'waiting_owner' : 'parked', now);
  } catch (error) {
    console.error(JSON.stringify({ event: 'outcome_settle_wait_failed', request_id: requestId, error: String(error) }));
  }
}

/**
 * Closes open rows older than `ageMs` (of one request when given, else all): `empty` when no one but the hub left an event
 * on the request since the grant, else `returned`.
 */
async function closeStale(env: Env, now: number, requestId: number | null, ageMs: number): Promise<number> {
  const at = new Date(now).toISOString();
  const cutoff = new Date(now - ageMs).toISOString();
  const res = await env.DB.prepare(
    `UPDATE dispatch_outcomes SET settled_at = ?1,
       outcome = CASE WHEN EXISTS (SELECT 1 FROM events e WHERE e.request_id = dispatch_outcomes.request_id
                                     AND e.created_at > dispatch_outcomes.granted_at AND e.actor = ?4)
                      THEN 'returned' ELSE 'empty' END,
       minutes = MAX(0, CAST(ROUND((julianday(?1) - julianday(granted_at)) * 1440) AS INTEGER))
     WHERE outcome = 'open' AND granted_at <= ?2 AND (?3 IS NULL OR request_id = ?3)`,
  ).bind(at, cutoff, requestId, SESSION_ACTOR).run();
  return Number(res.meta?.changes ?? 0);
}

/** The next hand-over of the same request after this row's grant ('9999' when none): what follows belongs to that row. */
const NEXT_GRANT = `COALESCE((SELECT MIN(n2.granted_at) FROM dispatch_outcomes n2
  WHERE n2.request_id = dispatch_outcomes.request_id AND n2.granted_at > dispatch_outcomes.granted_at), '9999')`;
/** Sessions tied to the row's request in its window, each weighed by 1 ÷ the requests the session worked. */
const SESSION_SHARE = (column: string): string => `COALESCE((
  SELECT SUM(s.v * 1.0 / n.c) FROM ai_session_requests a
    JOIN (SELECT session_id, SUM(${column}) AS v FROM ai_session_usage GROUP BY session_id) s ON s.session_id = a.session_id
    JOIN (SELECT session_id, COUNT(*) AS c FROM ai_session_requests GROUP BY session_id) n ON n.session_id = a.session_id
   WHERE a.request_id = dispatch_outcomes.request_id AND a.created_at >= dispatch_outcomes.granted_at AND a.created_at < ${NEXT_GRANT}), 0)`;

/**
 * Sweep: closes stale open rows, flags delivered rows reopened afterwards as rework, and refills the cost and tokens of
 * recent rows from the measured session usage (list price per session ÷ requests the session worked, from the row's
 * grant until the next hand-over of the request (usage links land when a later push names the request, after delivery)).
 * RT-1526: also how many times the delivery was reopened and the AI acceptance check's state of that delivery.
 */
export async function refreshOutcomes(env: Env, now = Date.now()): Promise<{ closed: number }> {
  const closed = await closeStale(env, now, null, STALE_OPEN_MS);
  await env.DB.prepare(
    `UPDATE dispatch_outcomes SET rework = 1
     WHERE outcome = 'delivered' AND rework = 0 AND EXISTS (
       SELECT 1 FROM events o WHERE o.request_id = dispatch_outcomes.request_id AND o.kind = 'action:reopen' AND o.created_at > dispatch_outcomes.settled_at)`,
  ).run();
  const since = new Date(now - COST_WINDOW_MS).toISOString();
  await env.DB.prepare(
    `UPDATE dispatch_outcomes SET cost_usd = ${SESSION_SHARE('list_cost_usd')},
       tokens = CAST(ROUND(${SESSION_SHARE('input_tokens + output_tokens + cache_read + cache_write_5m + cache_write_1h')}) AS INTEGER)
     WHERE granted_at >= ?`,
  ).bind(since).run();
  await env.DB.prepare(
    `UPDATE dispatch_outcomes SET
       reopens = (SELECT COUNT(*) FROM events o WHERE o.request_id = dispatch_outcomes.request_id AND o.kind = 'action:reopen'
                    AND o.created_at > dispatch_outcomes.settled_at AND o.created_at < ${NEXT_GRANT}),
       accept_state = COALESCE((SELECT c.state FROM accept_checks c WHERE c.request_id = dispatch_outcomes.request_id
                    AND c.delivered_at >= dispatch_outcomes.granted_at AND c.delivered_at < ${NEXT_GRANT} ORDER BY c.id DESC LIMIT 1), '')
     WHERE outcome = 'delivered' AND granted_at >= ?`,
  ).bind(since).run();
  return { closed };
}

interface Row {
  id: number; request_id: number; project_id: string; account: string; tier: string; model: string; effort: string; reviewer: string;
  granted_at: string; settled_at: string; outcome: Outcome; minutes: number; review_rounds: number; failed_rounds: number; cost_usd: number; rework: number;
  tokens: number; reopens: number; accept_state: string; task_class: string;
}
export interface Group {
  key: string; handovers: number; delivered: number; empty: number; returned: number; parked: number; open: number; rework: number;
  delivered_pct: number | null; empty_pct: number | null; rework_pct: number | null; cost_usd: number; cost_per_delivery_usd: number | null; avg_minutes: number | null;
}
export interface LedgerArgs { days?: number; project_id?: string; limit?: number }

/** Acceptance-check states that say the delivery missed the bar (RT-1526); running/failed (the check itself) say nothing. */
const ACCEPT_MISSED = new Set(['fail', 'missing_evidence']);
/**
 * First-time accepted (RT-1045): delivered, no failed review round, not reopened afterwards, and (RT-1526) the AI
 * acceptance check of that delivery did not find it short. Explicit fields, no denylist of bad outcomes.
 */
export const isFirstAccepted = (r: Pick<Row, 'outcome' | 'rework' | 'failed_rounds'> & { accept_state?: string }): boolean =>
  r.outcome === 'delivered' && r.rework === 0 && r.failed_rounds === 0 && !ACCEPT_MISSED.has(r.accept_state ?? '');

const rate = (n: number, d: number): number | null => (d > 0 ? Math.round((n / d) * 1000) / 10 : null);
const round2 = (n: number): number => Math.round(n * 100) / 100;

/** Pure: one group of rows summarised. Rework is measured over the delivered ones, the others over every settled hand-over. */
export function summarise(key: string, rows: readonly Pick<Row, 'outcome' | 'rework' | 'cost_usd' | 'minutes'>[]): Group {
  const count = (o: Outcome) => rows.filter((r) => r.outcome === o).length;
  const delivered = count('delivered');
  const open = count('open');
  const settled = rows.length - open;
  const cost = rows.reduce((s, r) => s + r.cost_usd, 0);
  const rework = rows.filter((r) => r.outcome === 'delivered' && r.rework === 1).length;
  const minutes = rows.filter((r) => r.outcome !== 'open' && r.minutes > 0).map((r) => r.minutes);
  return {
    key, handovers: rows.length, delivered, empty: count('empty'), returned: count('returned'), parked: count('parked') + count('waiting_owner'), open, rework,
    delivered_pct: rate(delivered, settled), empty_pct: rate(count('empty'), settled), rework_pct: rate(rework, delivered), cost_usd: round2(cost),
    cost_per_delivery_usd: delivered > 0 ? round2(cost / delivered) : null,
    avg_minutes: minutes.length ? Math.round(minutes.reduce((s, m) => s + m, 0) / minutes.length) : null,
  };
}

const by = (rows: Row[], pick: (r: Row) => string): Group[] =>
  [...new Set(rows.map(pick))].sort().map((key) => summarise(key || '(none)', rows.filter((r) => pick(r) === key)));

/** Read only: the ledger over the last `days` (default 14, at most 90), overall and by model, account, tier and project. */
export async function outcomeLedger(env: Env, args: LedgerArgs = {}, now = Date.now()) {
  const days = Math.min(90, Math.max(1, Math.floor(Number(args.days) || 14)));
  const limit = Math.min(100, Math.max(0, Math.floor(Number(args.limit ?? 20))));
  await refreshOutcomes(env, now);
  const { results } = await env.DB.prepare(
    'SELECT * FROM dispatch_outcomes WHERE granted_at >= ?1 AND (?2 = \'\' OR project_id = ?2) ORDER BY id DESC',
  ).bind(new Date(now - days * DAY_MS).toISOString(), args.project_id ?? '').all<Row>();
  return {
    days, project_id: args.project_id ?? null, total: summarise('all', results),
    by_model: by(results, (r) => r.model), by_account: by(results, (r) => r.account), by_tier: by(results, (r) => r.tier),
    by_project: by(results, (r) => r.project_id),
    recent: results.slice(0, limit).map((r) => ({
      code: requestCode(r.request_id), project_id: r.project_id, account: r.account, tier: r.tier, model: r.model, effort: r.effort, reviewer: r.reviewer,
      outcome: r.outcome, minutes: r.minutes, review_rounds: r.review_rounds, failed_rounds: r.failed_rounds, cost_usd: round2(r.cost_usd),
      rework: r.rework === 1, granted_at: r.granted_at,
    })),
    note: 'delivered_pct and empty_pct are over settled hand-overs; rework_pct over delivered ones; cost is the list price of the measured sessions tied to the request, split over the requests each session worked.',
  };
}
