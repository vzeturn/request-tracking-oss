import type { Env } from '../env';
import { isEmergency } from '../shared';
import { getSetting } from './settings';

/**
 * Urgent work is billed at a higher hourly rate to make up for the extra effort (owner 2026-11-29): labor and design
 * hours logged on an emergency request (urgent priority, or a critical/blocker bug — see isEmergency) are priced at
 * rate × this multiplier. Runtime setting so the owner can tune it; "1" turns the surcharge off.
 */
export const URGENT_MULTIPLIER_KEY = 'billing_urgent_multiplier';
export const URGENT_MULTIPLIER_DEFAULT = 1.2;
/** Upper bound against a typo (e.g. "12") silently multiplying a bill. */
const MAX_MULTIPLIER = 3;

export function urgentMultiplier(raw: string): number {
  const value = Number(raw.trim());
  if (raw.trim() === '' || !Number.isFinite(value) || value < 1 || value > MAX_MULTIPLIER) return URGENT_MULTIPLIER_DEFAULT;
  return value;
}

export async function rateMultiplierFor(
  env: Env, request: { priority?: unknown; severity?: unknown } | null,
): Promise<number> {
  if (!request || !isEmergency(request.priority as string | null, request.severity as string | null)) return 1;
  return urgentMultiplier(await getSetting(env, URGENT_MULTIPLIER_KEY));
}
