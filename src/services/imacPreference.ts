import type { Env } from '../env';
import { loadTuning, type DispatchTuning } from './dispatchTuning';
import { IMAC_MACHINE, LIVE_MS, OFFLINE_NOTE } from './fleet';
import { markImacNeeded } from './imacNeeded';
import { releaseNonPhysicalMarks } from './cloudPrep';
import { syncFableWork, type FableSync } from './fableImac';
import { markImacOnlyProjects } from './imacOnlyProjects';

/**
 * RT-1072 (owner 2026-11-24): only work that truly needs the physical iMac is given to it. The RT-1056 preference
 * (upgrade work of chosen projects goes to the online iMac) and the RT-1062 loop rule (work the cloud put down twice goes
 * to the iMac) no longer mark anything: the cloud upgrades itself instead. Each pass marks only content that names
 * physical work (markImacNeeded) and takes off every other mark with an event saying why (releaseNonPhysicalMarks).
 * RT-1301: work that must use Fable is the one other thing given to the iMac, while it is online (syncFableWork).
 */
export type ImacState = 'online' | 'offline' | 'unknown';

export async function imacState(env: Env, now: number, releaseMinutes: number): Promise<{ state: ImacState; quietMs: number }> {
  const row = await env.DB.prepare('SELECT note, seen_at FROM machines WHERE id = ?').bind(IMAC_MACHINE)
    .first<{ note: string; seen_at: string }>();
  if (!row) return { state: 'unknown', quietMs: 0 };
  const quietMs = now - Date.parse(row.seen_at);
  if (row.note !== OFFLINE_NOTE && quietMs <= LIVE_MS) return { state: 'online', quietMs };
  const gone = row.note === OFFLINE_NOTE || (releaseMinutes > 0 && quietMs > releaseMinutes * 60_000);
  return { state: gone ? 'offline' : 'unknown', quietMs };
}

export interface PreferenceSync { state: ImacState; released: number[]; needed: number[]; fable: FableSync; imacOnly: number[] }

/** One pass; safe to call before every dispatch and on every cron tick. */
export async function syncImacPreference(env: Env, now = Date.now(), tuning?: DispatchTuning): Promise<PreferenceSync> {
  const t = tuning ?? await loadTuning(env);
  const { state } = await imacState(env, now, t.imac_offline_release_minutes);
  const at = new Date(now).toISOString();
  const needed = await markImacNeeded(env, at);
  const released = await releaseNonPhysicalMarks(env, at);
  const fable = await syncFableWork(env, now, state);
  const imacOnly = await markImacOnlyProjects(env, at, t.imac_only_projects);
  return { state, released, needed, fable, imacOnly };
}
