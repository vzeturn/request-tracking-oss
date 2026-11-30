import type { Env } from '../env';
import { DISPATCH_NOTE, STALL_MS, busySql } from './cloudDispatch';
import { STALE_ACTIVE_MS } from './hubCodeLoops';
import { HUB_HOLDER } from './hubEasyRuns';

/**
 * RT-1621 review, finding 8 (owner rule 2026-11-29: one request per project at a time, so two workers never fight over
 * one repo). The hub code lane starts a new job, the next slice of a plan or the resume of a paused job only on a
 * project nobody else works:
 *   - the hub itself: an open code job of another request (running in a tick, or a loop active/paused across ticks),
 *     an active slice plan of another request that can still go on, or a ship job (queued, deploying, verifying);
 *   - outside: a live cloud session on the project (cloudDispatch busySql, the same rows the dispatcher counts) or a
 *     request of the project claimed by any other holder (iMac, cloud, a session) whose claim has not run out.
 * Jobs of one tick may still run side by side on different projects, never two on one project. The check is read
 * before the work starts, not taken atomically: two overlapping ticks may still both pass it in the same second (the
 * claim of the request itself stays atomic, claimForHub).
 */

export type HoldKind = 'running' | 'paused' | 'plan' | 'ship';

export interface LaneHolds {
  /** project -> request id -> what the hub holds it with. */
  hub: Map<string, Map<number, Set<HoldKind>>>;
  /** Projects a cloud session or another machine works now. */
  outside: Set<string>;
}

/** Hub work open per project. ?1 = oldest start of a running job with no loop yet that still counts (a tick lasts ~15 min). */
const HUB_SQL = `SELECT r.project_id, j.request_id, CASE WHEN lp.state = 'paused' THEN 'paused' ELSE 'running' END AS kind
    FROM hub_code_jobs j JOIN requests r ON r.id = j.request_id
    LEFT JOIN hub_code_loops lp ON lp.run_id = j.id AND lp.state IN ('active', 'paused')
   WHERE j.state = 'running' AND (lp.run_id IS NOT NULL OR j.created_at >= ?1)
  UNION ALL
  SELECT r.project_id, pl.request_id, 'plan' FROM hub_code_plans pl JOIN requests r ON r.id = pl.request_id
   WHERE pl.state = 'active' AND pl.round_key = COALESCE(r.decided_at, '') AND r.status = 'approved' AND r.waiting_on = '' AND r.owner_hold = 0
  UNION ALL
  SELECT s.project_id, s.request_id, 'ship' FROM hub_ship_jobs s WHERE s.state IN ('queued', 'deploying', 'verifying')`;

/**
 * Projects worked from outside the hub lane. Binds as busySql: ?1 stall cutoff, ?2 now, ?6 dispatch note; ?7 the hub.
 * Built at call time: cloudDispatch reaches hubCode again through its own imports (opsAgent), so busySql is not yet
 * defined while this module loads.
 */
const outsideSql = (): string => `WITH busy AS (${busySql(false)})
  SELECT project_id FROM busy WHERE n > 0
  UNION
  SELECT r.project_id FROM requests r WHERE r.claimed_by NOT IN ('', ?7) AND r.claim_until > ?2`;

export async function laneHolds(env: Env, now: number): Promise<LaneHolds> {
  const [hubRows, outsideRows] = await Promise.all([
    env.DB.prepare(HUB_SQL).bind(new Date(now - STALE_ACTIVE_MS).toISOString()).all<{ project_id: string; request_id: number; kind: HoldKind }>(),
    env.DB.prepare(outsideSql())
      .bind(new Date(now - STALL_MS).toISOString(), new Date(now).toISOString(), null, null, null, `${DISPATCH_NOTE}%`, HUB_HOLDER)
      .all<{ project_id: string }>(),
  ]);
  const hub = new Map<string, Map<number, Set<HoldKind>>>();
  for (const row of hubRows.results) {
    const project = String(row.project_id);
    const requests = hub.get(project) ?? new Map<number, Set<HoldKind>>();
    const kinds = requests.get(Number(row.request_id)) ?? new Set<HoldKind>();
    kinds.add(row.kind);
    requests.set(Number(row.request_id), kinds);
    hub.set(project, requests);
  }
  return { hub, outside: new Set(outsideRows.results.map((row) => String(row.project_id))) };
}

/**
 * Why `requestId` may not start on `project` now ('' = free): 'outside', or the hold kind of another request. A resume
 * is not held back by another paused job (two paused on one project can only date from before this rule; they take
 * turns, one per tick, instead of both going stale).
 */
export function heldFor(holds: LaneHolds, project: string, requestId: number, opts: { resume?: boolean } = {}): string {
  if (holds.outside.has(project)) return 'outside';
  for (const [id, kinds] of holds.hub.get(project) ?? []) {
    if (id === requestId || (opts.resume && kinds.has('paused'))) continue;
    return [...kinds].join('+');
  }
  return '';
}

/**
 * The rows (in order) this tick may start, at most `slots`: one per project, none on a held project or on one
 * `taken` earlier this tick (a resume). Adds the projects it takes to `taken`; logs what it passed over.
 */
export function freeRows<T extends Record<string, unknown>>(rows: T[], holds: LaneHolds, taken: Set<string>, slots: number, opts: { resume?: boolean } = {}): T[] {
  const picked: T[] = [];
  const passed: string[] = [];
  for (const row of rows) {
    if (picked.length >= slots) break;
    const project = String(row.project_id);
    const why = taken.has(project) ? 'this_tick' : heldFor(holds, project, Number(row.id), opts);
    if (why) {
      passed.push(`${Number(row.id)}@${project}:${why}`);
      continue;
    }
    taken.add(project);
    picked.push(row);
  }
  if (passed.length) console.info(JSON.stringify({ event: 'hub_code_project_busy', resume: Boolean(opts.resume), passed: passed.slice(0, 20) }));
  return picked;
}

/**
 * RT-1687: runs that overlap (a drive and the cron's safety net, two drives) read the holds at the same moment and may
 * each start a request of one project. Asked right after a job row is inserted: true when an earlier running job of
 * another request holds the project, so this one yields and the rule "one request per project" stands.
 */
export async function lostProjectRace(env: Env, runId: number, requestId: number, projectId: string): Promise<boolean> {
  const row = await env.DB.prepare(
    `SELECT 1 AS held FROM hub_code_jobs j JOIN requests r ON r.id = j.request_id
      WHERE j.state = 'running' AND j.id < ? AND j.request_id <> ? AND r.project_id = ? LIMIT 1`,
  ).bind(runId, requestId, projectId).first();
  return row !== null;
}
