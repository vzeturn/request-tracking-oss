import type { Env } from '../env';
import type { LoopState } from './hubCodeFull';
import { parseRepos } from './hubCodeRepos';

/**
 * RT-1621 (ADR 0165): full code jobs that outlive one cron tick. The Worker's scheduled run has a wall of about 15
 * minutes; a job that is still working when its tick ends saves its loop here (migration 0147, hub_code_loops) and keeps
 * its runner workspace open (the runner keeps a job touched within KEEP_MINUTES, deploy/code-runner/lib.mjs reapable).
 * The next tick takes the paused loop first and continues it from the saved step, so a job is capped by hub_code_budget
 * (steps, minutes, USD summed over its ticks), never by one tick.
 * state: active (a tick works it), paused (saved, waiting for a tick), closed (the job ended).
 */

/** SQL (alias r = requests): the request has a full job that is open across cron ticks. */
export const OPEN_LOOP_SQL = "EXISTS (SELECT 1 FROM hub_code_loops lp WHERE lp.request_id = r.id AND lp.state IN ('active', 'paused'))";

/** A loop that no tick touched for this long is lost: active = its tick died (a tick lasts at most ~15 minutes);
 * paused = no tick took it before the runner may reap the workspace (KEEP_MINUTES = 30). */
export const STALE_ACTIVE_MS = 20 * 60_000;
const STALE_PAUSED_MS = 25 * 60_000;

/** RT-1687 (ADR 0175): faults a job may continue after, from its checkpoint, before it fails. */
const MAX_FAULTS = 3;

/** `owner` (RT-1687): the Workflow instance that works the loop; '' for a cron tick. */
export async function openLoop(env: Env, runId: number, requestId: number, runnerJob: string, baseSha: string, at: string, owner = ''): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO hub_code_loops (run_id, request_id, runner_job, base_sha, state, owner, created_at, updated_at) VALUES (?, ?, ?, ?, 'active', ?, ?, ?)`,
  ).bind(runId, requestId, runnerJob, baseSha, owner, at, at).run();
}

export interface LoopTotals { usedMs: number; calls: number; cost: number }

/** Saves the loop at the end of a tick; it then waits, paused, for the next tick. */
export async function saveLoop(env: Env, runId: number, state: LoopState, totals: LoopTotals, at: string): Promise<void> {
  const run = await env.DB.prepare(
    `UPDATE hub_code_loops SET state = 'paused', loop = ?, steps = ?, used_ms = ?, calls = ?, cost_usd = ?, updated_at = ?
      WHERE run_id = ? AND state = 'active'`,
  ).bind(JSON.stringify(state), state.step, Math.round(totals.usedMs), totals.calls, totals.cost, at, runId).run();
  if (!run.meta.changes) throw new Error(`hub_code_loops ${runId}: not active, loop not saved`);
}

/**
 * RT-1687 (ADR 0175): the loop as it stands after a step, written while the job keeps working. A step that dies (the
 * Worker replaced, a fault of the runner or the model) continues from here instead of losing the job. False when the
 * loop is no longer this tick's (closed or taken back); the job goes on, its next save or close settles it.
 */
export async function checkpointLoop(env: Env, runId: number, state: LoopState, totals: LoopTotals, at: string): Promise<boolean> {
  const run = await env.DB.prepare(
    `UPDATE hub_code_loops SET loop = ?, steps = ?, used_ms = ?, calls = ?, cost_usd = ?, updated_at = ? WHERE run_id = ? AND state = 'active'`,
  ).bind(JSON.stringify(state), state.step, Math.round(totals.usedMs), totals.calls, totals.cost, at, runId).run();
  return Boolean(run.meta.changes);
}

/** RT-1687: a job that hit a transient fault waits, paused at its checkpoint, for the next tick. False when it has no
 * checkpoint or used up MAX_FAULTS: the job then fails as before. */
export async function faultLoop(env: Env, runId: number, at: string): Promise<boolean> {
  const run = await env.DB.prepare(
    "UPDATE hub_code_loops SET state = 'paused', faults = faults + 1, updated_at = ? WHERE run_id = ? AND state = 'active' AND loop <> '' AND faults < ?",
  ).bind(at, runId, MAX_FAULTS).run();
  return Boolean(run.meta.changes);
}

/** RT-1687: the loops an earlier, dead attempt of this Workflow instance's step left active go back to paused (one
 * fault each), so the retried step continues them. One instance runs one step at a time, so they cannot be at work. */
export async function reclaimLoops(env: Env, owner: string, at: string): Promise<number> {
  if (!owner) return 0;
  const run = await env.DB.prepare(
    "UPDATE hub_code_loops SET state = 'paused', faults = faults + 1, updated_at = ? WHERE state = 'active' AND owner = ? AND loop <> '' AND faults < ?",
  ).bind(at, owner, MAX_FAULTS).run();
  return Number(run.meta.changes) || 0;
}

/** Takes a paused loop for this tick; false when another tick took it first. */
export async function takeLoop(env: Env, runId: number, at: string, owner = ''): Promise<boolean> {
  const run = await env.DB.prepare("UPDATE hub_code_loops SET state = 'active', ticks = ticks + 1, owner = ?, updated_at = ? WHERE run_id = ? AND state = 'paused'")
    .bind(owner, at, runId).run();
  return Boolean(run.meta.changes);
}

export async function closeLoop(env: Env, runId: number, at: string): Promise<void> {
  await env.DB.prepare("UPDATE hub_code_loops SET state = 'closed', loop = '', updated_at = ? WHERE run_id = ? AND state <> 'closed'").bind(at, runId).run();
}

/** Gives a paused attempt back (the request changed while it waited): the loop and its job row go, so a later tick
 * may start the request again from scratch once it is eligible. */
export async function dropLoop(env: Env, runId: number): Promise<void> {
  await env.DB.batch([
    env.DB.prepare('DELETE FROM hub_code_loops WHERE run_id = ?').bind(runId),
    env.DB.prepare('DELETE FROM hub_code_jobs WHERE id = ?').bind(runId),
  ]);
}

export function parseLoop(text: unknown, runId: number): LoopState {
  let value: Partial<LoopState> | null = null;
  try {
    value = JSON.parse(String(text)) as Partial<LoopState>;
  } catch (error) {
    throw new Error(`hub_code_loops ${runId}: saved loop unreadable (${String(error).slice(0, 100)})`);
  }
  if (!value || !Number.isInteger(value.step) || !Array.isArray(value.turns)) throw new Error(`hub_code_loops ${runId}: saved loop malformed`);
  return {
    step: value.step!, turns: value.turns, readSet: value.readSet ?? [], edited: value.edited ?? [],
    lastEdit: value.lastEdit ?? -1, lastGood: value.lastGood ?? -1, testCmd: value.testCmd ?? '', tested: value.tested === true,
    // RT-1624: a risky-lane job keeps its lane, its review count and the last findings across ticks.
    ...(value.risky === true ? { risky: true, reviews: Number.isInteger(value.reviews) ? value.reviews : 0, findings: typeof value.findings === 'string' ? value.findings : '' } : {}),
    // RT-1621 (ADR 0173): the plan hint and the refused hand-backs stay with the job across ticks.
    ...(typeof value.hint === 'string' && value.hint ? { hint: value.hint } : {}),
    ...(Number.isInteger(value.handoffs) && Number(value.handoffs) > 0 ? { handoffs: Number(value.handoffs) } : {}),
    // RT-1626: the mounted secondary repos and their opening commits, so the resumed job pushes to each of them.
    ...(parseRepos(value.repos).length ? { repos: parseRepos(value.repos) } : {}),
  };
}

/** A loop with what a tick needs to continue it: the job row, the request (re-checked) and its active plan. */
const LOOP_SELECT = `SELECT l.run_id, l.request_id AS id, l.runner_job, l.base_sha, l.loop, l.steps, l.used_ms, l.calls, l.cost_usd, l.ticks, l.state AS loop_state,
         j.round_key, j.repo, r.project_id, r.title, r.description, r.acceptance_criteria, r.decided_at,
         r.status, r.requires_imac, r.owner_hold, r.waiting_on,
         pl.slices AS plan_slices, pl.next_slice AS plan_next, pl.attempts AS plan_attempts, pl.state AS plan_state
    FROM hub_code_loops l
    JOIN hub_code_jobs j ON j.id = l.run_id AND j.state = 'running'
    JOIN requests r ON r.id = l.request_id
    LEFT JOIN hub_code_plans pl ON pl.request_id = r.id AND pl.round_key = COALESCE(r.decided_at, '') AND pl.state = 'active'`;

export async function pausedLoops(env: Env, limit: number): Promise<Array<Record<string, unknown>>> {
  if (limit <= 0) return [];
  const rows = await env.DB.prepare(`${LOOP_SELECT} WHERE l.state = 'paused' ORDER BY l.updated_at, l.run_id LIMIT ?`).bind(limit).all<Record<string, unknown>>();
  return rows.results;
}

export async function staleLoops(env: Env, now: number): Promise<Array<Record<string, unknown>>> {
  const rows = await env.DB.prepare(
    `${LOOP_SELECT} WHERE (l.state = 'active' AND l.updated_at < ?) OR (l.state = 'paused' AND l.updated_at < ?) ORDER BY l.run_id LIMIT 20`,
  ).bind(new Date(now - STALE_ACTIVE_MS).toISOString(), new Date(now - STALE_PAUSED_MS).toISOString()).all<Record<string, unknown>>();
  return rows.results;
}
