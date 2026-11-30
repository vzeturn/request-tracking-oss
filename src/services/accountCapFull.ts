import type { Env } from '../env';
import { fireTargets, laneFor, type LaneFilter } from './accountLanes';
import { capSessions } from './cloudDispatch';

/**
 * RT-1304: the accounts whose session cap is already held (plus `starting`, wakes still starting in a lane). assessTargets
 * counts them as full, so under the `priority` policy the next account of the order takes the work instead of idling:
 * with the first account at its cap, eight urgent requests waited while the fallback account sat ready.
 */
export async function capFullAccounts(env: Env, now: number, starting: (lane: LaneFilter) => number = () => 0): Promise<Set<string>> {
  const full = new Set<string>();
  for (const target of fireTargets(env)) {
    const lane = await laneFor(env, target.name, now);
    if ((await capSessions(env, now, target, lane)) + starting(lane) >= target.sessions) full.add(target.name);
  }
  return full;
}
