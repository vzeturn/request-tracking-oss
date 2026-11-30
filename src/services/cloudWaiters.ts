import type { Env } from '../env';
import type { AccountName } from './accountLanes';

/**
 * Repo-keeping sessions (owner 2026-11-21): a cloud session that ran out of work on its project does not end at once.
 * It asks again with {"wait": true}; the hub notes it as the project's waiter and tells it to sleep WAIT_POLL_SECONDS
 * and ask again, for up to WAIT_IDLE_MS of idleness. New work on that project goes to the waiter instead of waking a
 * fresh session, so the environment setup (toolchains, bootstrap, checkout) is not paid again for every request.
 */

export const WAIT_POLL_SECONDS = 100;
export const WAIT_IDLE_MS = 30 * 60_000;
/** A waiter that has not asked again for this long is gone (session ended, crashed or timed out). */
const WAITER_STALE_MS = (WAIT_POLL_SECONDS * 2 + 60) * 1000;
/** Requests one waiter takes on its next ask (a batch, BATCH_SIZE in batches.ts). */
export const WAITER_TAKES = 3;

const PREFIX = 'cloud_waiter:';
const keyOf = (project: string, account: AccountName): string => `${PREFIX}${project}:${account}`;

interface WaiterState { since: number; seen: number }
export interface Waiter { project_id: string; account: string }

/**
 * Records an idle ask of a waiting session. Returns how long it should sleep before asking again, or null when it
 * has been idle long enough and should end.
 */
export async function keepWaiting(env: Env, project: string, account: AccountName, now: number): Promise<number | null> {
  const key = keyOf(project, account);
  const raw = await env.DB.prepare('SELECT value FROM settings WHERE key = ?').bind(key).first<string>('value');
  let state: WaiterState | null = null;
  try { state = raw ? (JSON.parse(raw) as WaiterState) : null; } catch { state = null; }
  const since = state && now - state.seen < WAITER_STALE_MS ? state.since : now;
  if (now - since >= WAIT_IDLE_MS) {
    await dropWaiter(env, project, account);
    return null;
  }
  await env.DB.prepare(
    `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
  ).bind(key, JSON.stringify({ since, seen: now }), new Date(now).toISOString()).run();
  return WAIT_POLL_SECONDS;
}

/** The waiter took work (or left): it is a working session again, counted by its claims. */
export async function dropWaiter(env: Env, project: string, account: AccountName): Promise<void> {
  await env.DB.prepare('DELETE FROM settings WHERE key = ?').bind(keyOf(project, account)).run();
}

/** Sessions waiting for work now, with the organisation of their project. */
export async function liveWaiters(env: Env, now: number): Promise<Array<Waiter & { org: string }>> {
  const { results } = await env.DB.prepare(
    `SELECT s.key, s.value, p.org FROM settings s
     JOIN projects p ON p.id = substr(s.key, ?2, instr(substr(s.key, ?2), ':') - 1)
     WHERE s.key LIKE ?1`,
  ).bind(`${PREFIX}%`, PREFIX.length + 1).all<{ key: string; value: string; org: string }>();
  const live: Array<Waiter & { org: string }> = [];
  for (const row of results) {
    let state: WaiterState | null = null;
    try { state = JSON.parse(row.value) as WaiterState; } catch { continue; }
    if (!state || now - state.seen >= WAITER_STALE_MS) continue;
    const rest = row.key.slice(PREFIX.length);
    const cut = rest.lastIndexOf(':');
    live.push({ project_id: rest.slice(0, cut), account: rest.slice(cut + 1), org: row.org });
  }
  return live;
}
