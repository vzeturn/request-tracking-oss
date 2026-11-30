import type { Env } from '../env';
import { HUB_LANES, LANE_MAX_MISSES, LANE_MIN_CONFIDENCE, type HubLane } from './laneFit';
import { getSetting } from './settings';

/**
 * RT-1621 (ADR 0173): the lane fit's tunable policy as a runtime setting instead of constants. `lane_fit` = JSON
 * {"min_confidence": {"hub_code": 0.6, "hub_code_risky": 0.55, "hub_plan": 0.55}, "max_misses": 2, "until": "<ISO time>"}.
 * Every part is optional; a missing or out-of-range value falls back to the default of laneFit.ts, an unreadable setting
 * to all defaults. `until` is the override's expiry: past it the defaults apply again, so a trial value cannot stay
 * forgotten. Pure parser; the loader reads the setting.
 */

export const LANE_FIT_KEY = 'lane_fit';
/** A confidence floor outside this range is a typo, not a policy: the default is used. */
export const MIN_CONFIDENCE_RANGE: readonly [number, number] = [0.4, 0.95];
export const MAX_MISSES_CEILING = 5;

export interface LaneTuning { min_confidence: Record<HubLane, number>; max_misses: number; until: string | null; note: string }

const defaults = (note: string): LaneTuning => ({ min_confidence: { ...LANE_MIN_CONFIDENCE }, max_misses: LANE_MAX_MISSES, until: null, note });

export function parseLaneTuning(raw: string, now: number): LaneTuning {
  if (!raw.trim()) return defaults('default');
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch (error) {
    console.warn(JSON.stringify({ event: 'lane_fit_setting_unreadable', error: String(error).slice(0, 200) }));
    return defaults('unreadable setting: default');
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    console.warn(JSON.stringify({ event: 'lane_fit_setting_unreadable', error: 'not an object' }));
    return defaults('unreadable setting: default');
  }
  const stored = value as { min_confidence?: unknown; max_misses?: unknown; until?: unknown };
  const until = typeof stored.until === 'string' && stored.until ? stored.until : null;
  if (until && !(Date.parse(until) > now)) return defaults(`expired at ${until}: default`);
  const out = defaults('');
  out.until = until;
  const floors = stored.min_confidence && typeof stored.min_confidence === 'object' ? stored.min_confidence as Record<string, unknown> : {};
  for (const lane of HUB_LANES) {
    const n = floors[lane];
    if (typeof n === 'number' && n >= MIN_CONFIDENCE_RANGE[0] && n <= MIN_CONFIDENCE_RANGE[1]) out.min_confidence[lane] = n;
  }
  const misses = stored.max_misses;
  if (typeof misses === 'number' && Number.isInteger(misses) && misses >= 1) out.max_misses = Math.min(misses, MAX_MISSES_CEILING);
  return out;
}

export const loadLaneTuning = async (env: Env, now: number): Promise<LaneTuning> => parseLaneTuning(await getSetting(env, LANE_FIT_KEY), now);
