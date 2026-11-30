import { invalid, type Env } from '../env';
import { getSetting, setSetting } from './settings';

/**
 * The knobs the closed loop (RT-1049, ADR 0136) may change as experiments. `min`/`max` are the hard range (what the owner may
 * set, equal to the range parseTuning accepts); `safeMin`/`safeMax` are the narrower band the cron proposes inside. A value
 * is a number, or null = unset (the default applies). Reads and writes go to the stored settings directly, so this module
 * does not depend on dispatchTuning (which calls the experiments).
 */
export interface Knob {
  name: string;
  min: number; max: number; safeMin: number; safeMax: number; step: number;
  integer: boolean;
  read: (env: Env) => Promise<number | null>;
  write: (env: Env, value: number | null, at: string) => Promise<void>;
}

// accountLanes imports dispatchTuning, which calls the experiments: this file must not import it back (module cycle).
const ACCOUNT_IDS: readonly string[] = ['1', '2', '3', '4'];
const TUNING_SETTING = 'dispatch_tuning';
const EXPLORE_SETTING = 'bandit.explore';

async function storedTuning(env: Env): Promise<Record<string, unknown>> {
  const raw = await getSetting(env, TUNING_SETTING);
  if (!raw) return {};
  try { return JSON.parse(raw) as Record<string, unknown>; } catch (error) {
    // An unreadable tuning blob must not be overwritten silently with a partial one.
    throw invalid(`dispatch_tuning không đọc được (${error instanceof Error ? error.name : 'Error'}); sửa bằng set_dispatch_tuning trước.`);
  }
}

function tuningKnob(name: string, min: number, max: number, safeMin: number, safeMax: number, step: number): Knob {
  return {
    name, min, max, safeMin, safeMax, step, integer: true,
    read: async (env) => { const v = (await storedTuning(env))[name]; return typeof v === 'number' ? v : null; },
    write: async (env, value, at) => {
      const stored = await storedTuning(env);
      if (value === null) delete stored[name]; else stored[name] = value;
      await setSetting(env, TUNING_SETTING, JSON.stringify(stored), at);
    },
  };
}

const exploreKnob: Knob = {
  name: 'bandit.explore', min: 0, max: 1, safeMin: 0.05, safeMax: 0.25, step: 0.05, integer: false,
  read: async (env) => { const raw = (await getSetting(env, EXPLORE_SETTING)).trim(); const n = Number(raw); return raw !== '' && Number.isFinite(n) ? n : null; },
  write: async (env, value, at) => { await setSetting(env, EXPLORE_SETTING, value === null ? '' : String(value), at); },
};

function accountKnob(account: string, field: 'sessions' | 'fires'): Knob {
  const key = `account_config_account-${account}`;
  const load = async (env: Env): Promise<Record<string, unknown>> => {
    const raw = await getSetting(env, key);
    if (!raw) return {};
    try { return JSON.parse(raw) as Record<string, unknown>; } catch (error) {
      throw invalid(`${key} không đọc được (${error instanceof Error ? error.name : 'Error'}).`);
    }
  };
  return {
    name: `account:${account}:${field}`, min: 0, max: 50, safeMin: 0, safeMax: 50, step: 1, integer: true,
    read: async (env) => { const raw = (await load(env))[field]; const v = Number(raw); return raw !== undefined && Number.isFinite(v) ? v : null; },
    write: async (env, value, at) => {
      const cfg = await load(env);
      if (value === null) delete cfg[field]; else cfg[field] = String(value);
      await setSetting(env, key, JSON.stringify(cfg), at);
    },
  };
}

/** Dispatch knobs with a safe band for the cron; names are the fields of dispatch_tuning. */
export const TUNABLE: readonly Knob[] = [
  tuningKnob('batch_effort_minutes', 10, 1440, 45, 180, 15),
  tuningKnob('batch_silent_minutes', 10, 1440, 30, 120, 10),
  tuningKnob('fires_per_hour', 1, 200, 10, 28, 2),
  tuningKnob('min_queue_to_wake', 1, 20, 1, 4, 1),
  tuningKnob('session_idle_minutes', 0, 60, 5, 30, 5),
  tuningKnob('session_max_batches', 1, 20, 2, 6, 1),
  tuningKnob('reserve_pct', 0, 50, 5, 20, 5),
  tuningKnob('priority_age_boost_minutes', 0, 30 * 24 * 60, 60, 480, 30),
  tuningKnob('risk_threshold_pct', 1, 100, 8, 25, 2),
  exploreKnob,
];

/** The knob called `name` (a dispatch knob, bandit.explore, or account:<1-4>:sessions|fires); null when it is not tunable. */
export function knobOf(name: string): Knob | null {
  const found = TUNABLE.find((k) => k.name === name);
  if (found) return found;
  const m = /^account:([^:]+):(sessions|fires)$/.exec(name);
  return m && ACCOUNT_IDS.includes(m[1] as string) ? accountKnob(m[1] as string, m[2] as 'sessions' | 'fires') : null;
}

/** Throws unless `value` fits the hard range of `knob` (and the integer rule). */
export function checkValue(knob: Knob, value: number): void {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < knob.min || value > knob.max || (knob.integer && !Number.isInteger(value))) {
    throw invalid(`${knob.name}: ${knob.integer ? 'số nguyên' : 'số'} trong ${knob.min}–${knob.max} (nhận ${JSON.stringify(value)}).`);
  }
}

/** Names of the TUNABLE knobs that live in dispatch_tuning (set_dispatch_tuning fields). */
export const TUNING_KNOB_NAMES: ReadonlySet<string> = new Set(TUNABLE.filter((k) => !k.name.includes('.')).map((k) => k.name));
