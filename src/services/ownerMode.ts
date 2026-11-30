import type { Env } from '../env';
import { getSetting } from './settings';

/**
 * Owner mode of the hub's AI (RT-0712, ADR 0109): until the stored instant the AI approves and grants on the owner's
 * behalf the way the owner would. It is a setting, so it expires on its own and one delete switches it off.
 */
export const OWNER_MODE_KEY = 'ai_owner_mode_until';

export function ownerModeActive(value: string, now: number): boolean {
  const until = Date.parse(value);
  return Number.isFinite(until) && until > now;
}

export async function isOwnerMode(env: Env, now: number = Date.now()): Promise<boolean> {
  return ownerModeActive(await getSetting(env, OWNER_MODE_KEY), now);
}
