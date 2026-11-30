import type { Env } from '../env';
import { getSetting } from './settings';

/**
 * Full console access of the hub's AI (RT-0857, ADR 0111): the AI may call every tool a project's console offers, not
 * only those the project declared at handover. A project's own blocked_tools still win. On unless the setting is
 * "0" or "off"; deleting the setting leaves it on.
 */
export const FULL_ACCESS_KEY = 'ai_full_access';

export function fullAccessActive(value: string): boolean {
  const v = value.trim().toLowerCase();
  return v !== '0' && v !== 'off' && v !== 'false';
}

export async function isFullAccess(env: Env): Promise<boolean> {
  return fullAccessActive(await getSetting(env, FULL_ACCESS_KEY));
}
