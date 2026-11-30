import type { Env } from '../env';
import { getSetting } from './settings';

/**
 * RT-1533: the runtime switch of the deliver assist (evidence boxes prefilled from the hub's own evidence, and the part
 * only a person can check moved to a child request). The setting holds the ISO time the assist runs until; empty,
 * unreadable or past means off, which is the default, so a switch nobody renews turns itself off.
 */
export const DELIVER_ASSIST_KEY = 'deliver_assist_until';

/** Pure: whether the stored value keeps the assist on at `nowMs`. */
export function assistActive(value: string, nowMs: number): boolean {
  const until = Date.parse(value.trim());
  return Number.isFinite(until) && until > nowMs;
}

export async function deliverAssistOn(env: Env, nowMs: number): Promise<boolean> {
  return assistActive(await getSetting(env, DELIVER_ASSIST_KEY), nowMs);
}
