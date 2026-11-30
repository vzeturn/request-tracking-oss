import type { DispatchTuning } from './dispatchTuning';

/**
 * Account score of the `scored` dispatch policy (RT-1044, ADR 0125). Pure: readings, burn rates and models in, one score
 * per account out; the caller (accountLanes.readyTargets) decides what to do with it.
 *
 * Rank, not a unit: higher is better.
 *  - base = the tighter window's headroom after the burn forecast: 100 - (pct now + burn per hour x hours to reset),
 *    clamped to 0..100. No burn data counts as 0 and parts.burn says so; no reading at all counts as NO_READING_BASE.
 *  - boost: a window that resets soon (5 hours: tuning.reset_soon_minutes, week: tuning.week_reset_soon_hours) with quota
 *    left beyond the reserve would expire unused, so its usable share is added (RESET_BOOST x usable x closeness).
 *  - excluded `reserve`: a window projected to reach 100 - tuning.reserve_pct keeps that reserve for incidents; urgent
 *    work may use it, ordinary work gets no such account.
 *  - excluded `lane_mismatch`: the work needs a model the account is not enabled for (Sonnet-only never gets Opus work).
 */

export type ScoreExclusion = 'reserve' | 'lane_mismatch';
export type ScorePart = string | number | boolean | null;

export interface ScoreInput {
  account: string;
  five_hour_pct: number | null; five_hour_resets_at: string | null;
  seven_day_pct: number | null; seven_day_resets_at: string | null;
  /** Percentage points per hour of each window; null = no usage data (counted as 0). */
  burn_five_per_hour: number | null; burn_week_per_hour: number | null;
  /** Models the account is enabled for (haiku implied), as accountLanes.modelsOf gives them. */
  models: readonly string[];
  /** The account spent its hourly wakes: it stays ready as a fallback but ranks last. */
  hour_full?: boolean;
  /** Urgent work this account may take is waiting: it may use its reserve (overrides ScoreOptions.urgent). */
  urgent?: boolean;
}
export interface ScoreOptions {
  /** Urgent work may use the reserve (for every account without its own ScoreInput.urgent). */
  urgent?: boolean;
  /** Models the work needs (a route's model and reviewer); an account lacking one is excluded. */
  needs?: readonly string[];
}
export interface AccountScore {
  account: string;
  score: number;
  excluded?: ScoreExclusion;
  parts: Record<string, ScorePart>;
}
type Tuning = Pick<DispatchTuning, 'reset_soon_minutes' | 'week_reset_soon_hours' | 'reserve_pct'>;

/** Base of an account with no reading: neither favoured nor avoided. */
export const NO_READING_BASE = 50;
/** Points per percent of usable quota that is about to expire. */
export const RESET_BOOST = 1.5;
const FIVE_HOUR_H = 5;
const WEEK_H = 7 * 24;
const HOUR_MS = 3600_000;

interface Window { pct: number; headroom: number; projected: number; hoursToReset: number }

/** One window now; null without a percentage. A window that reset since the reading counts as empty and fresh. */
function windowOf(pct: number | null, resetsAt: string | null, lengthHours: number, burn: number, now: number): Window | null {
  if (pct === null) return null;
  const resetMs = resetsAt ? Date.parse(resetsAt) : Number.NaN;
  if (Number.isFinite(resetMs) && resetMs <= now) return { pct: 0, headroom: 100, projected: 0, hoursToReset: 0 };
  // Without a reset time the window may last its full length: the projection stays pessimistic.
  const hoursToReset = Number.isFinite(resetMs) ? (resetMs - now) / HOUR_MS : lengthHours;
  return { pct, headroom: Math.max(0, 100 - pct), projected: pct + burn * hoursToReset, hoursToReset };
}

const round1 = (n: number): number => Math.round(n * 10) / 10;
const clamp = (n: number, min: number, max: number): number => Math.min(max, Math.max(min, n));

/** Quota that would expire unused: the usable share (beyond the reserve) weighted by how close the reset is. */
function expiring(w: Window | null, soonMinutes: number, reserve: number): number {
  if (!w || w.hoursToReset <= 0) return 0; // a window that has just reset has nothing left to lose
  const minutes = w.hoursToReset * 60;
  const usable = Math.max(0, 100 - w.pct - reserve);
  if (minutes > soonMinutes || usable <= 0) return 0;
  return RESET_BOOST * usable * (0.5 + 0.5 * (1 - minutes / soonMinutes));
}

/** True when the account lacks a model the work needs (haiku is always enabled). */
export function lacksModels(models: readonly string[], needs: readonly string[] | undefined): boolean {
  return (needs ?? []).some((m) => m !== 'haiku' && !models.includes(m));
}

/** One score per input account, in input order. */
export function scoreAccounts(inputs: ScoreInput[], tuning: Tuning, now: number, options: ScoreOptions = {}): AccountScore[] {
  return inputs.map((input): AccountScore => {
    const measured = input.burn_five_per_hour !== null || input.burn_week_per_hour !== null;
    const five = windowOf(input.five_hour_pct, input.five_hour_resets_at, FIVE_HOUR_H, input.burn_five_per_hour ?? 0, now);
    const week = windowOf(input.seven_day_pct, input.seven_day_resets_at, WEEK_H, input.burn_week_per_hour ?? 0, now);
    const windows = [five, week].filter((w): w is Window => w !== null);
    const base = windows.length > 0 ? Math.min(...windows.map((w) => clamp(100 - w.projected, 0, 100))) : NO_READING_BASE;
    const fiveBoost = expiring(five, tuning.reset_soon_minutes, tuning.reserve_pct);
    const weekBoost = expiring(week, tuning.week_reset_soon_hours * 60, tuning.reserve_pct);
    const boost = Math.max(fiveBoost, weekBoost);
    const hourFull = input.hour_full === true;
    const score = hourFull ? 0 : round1(base + boost);
    const limit = 100 - tuning.reserve_pct;
    const overReserve = windows.some((w) => w.projected >= limit);
    const excluded: ScoreExclusion | undefined = lacksModels(input.models, options.needs) ? 'lane_mismatch'
      : overReserve && (input.urgent ?? options.urgent) !== true ? 'reserve' : undefined;
    const parts: Record<string, ScorePart> = {
      reading: windows.length > 0 ? 'ok' : 'none',
      burn: measured ? 'measured' : 'unavailable, assumed 0',
      burn_five_per_hour: input.burn_five_per_hour, burn_week_per_hour: input.burn_week_per_hour,
      headroom_five: five ? round1(five.headroom) : null, headroom_week: week ? round1(week.headroom) : null,
      projected_five: five ? round1(five.projected) : null, projected_week: week ? round1(week.projected) : null,
      minutes_to_five_reset: five ? Math.round(five.hoursToReset * 60) : null, minutes_to_week_reset: week ? Math.round(week.hoursToReset * 60) : null,
      base: round1(base), boost: round1(boost), reset_soon: boost > 0, over_reserve: overReserve, reserve_pct: tuning.reserve_pct,
      urgent: (input.urgent ?? options.urgent) === true, models: input.models.join(','), hour_full: hourFull,
    };
    return { account: input.account, score, ...(excluded ? { excluded } : {}), parts };
  });
}

/** The accounts a policy may use, best score first; ties keep the input order. */
export function rankScores(scores: AccountScore[]): AccountScore[] {
  return scores.filter((s) => !s.excluded).map((s, i) => ({ s, i })).sort((a, b) => b.s.score - a.s.score || a.i - b.i).map(({ s }) => s);
}
