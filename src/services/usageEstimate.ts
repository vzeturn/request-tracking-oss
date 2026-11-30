import type { Env } from '../env';
import type { ClaudePlan, LimitReading } from './accountLanes';
import { getSetting, setSetting } from './settings';

/**
 * Hub-side estimate of an account's usage windows (RT-0678, ADR 0104). The hub cannot read a Claude credential, and the
 * fire endpoint returns no limit headers, so an account without a fresh real reading is measured from the token usage its
 * cloud sessions push themselves (ai_session_usage, machine cloud-a<N>, 8-hour slots, list price in USD). The estimate is
 * always labelled: source "estimate", a confidence, and the age of its newest data. It never replaces a fresh real
 * reading and never holds an account by itself (a wrong estimate must not idle an account); it orders and informs.
 *
 * Known gap: only cloud sessions are counted, so work done interactively on the same account is invisible.
 */

const HOUR = 3600_000;
const SLOT_MS = 8 * HOUR;
const FIVE_HOUR_MS = 5 * HOUR;
const WEEK_MS = 7 * 24 * HOUR;

/** Capacity of a window in list-price USD, per plan. Defaults are first guesses; usage_cap_<plan>_<5h|7d> overrides. */
export const DEFAULT_CAPS: Record<ClaudePlan, { five: number; week: number }> = {
  pro: { five: 30, week: 300 },
  max: { five: 160, week: 1800 },
  ultra: { five: 320, week: 3600 },
};

export interface UsageSlot { start: number; usd: number }
export type Confidence = 'low' | 'medium';

export interface UsageEstimate {
  source: 'estimate';
  confidence: Confidence;
  five_hour_pct: number;
  seven_day_pct: number;
  five_hour_usd: number;
  seven_day_usd: number;
  /** ISO time of the newest slot that fed the estimate; null when there is no data. */
  data_until: string | null;
}

/** USD spent in the last `windowMs` before `now`, a slot counting in proportion to its overlap with the window. */
export function spentIn(slots: UsageSlot[], windowMs: number, now: number): number {
  const from = now - windowMs;
  let usd = 0;
  for (const slot of slots) {
    const end = slot.start + SLOT_MS;
    const overlap = Math.min(end, now) - Math.max(slot.start, from);
    if (overlap > 0) usd += slot.usd * (overlap / SLOT_MS);
  }
  return usd;
}

/** Pure part: the estimate from slots and capacities. A usage slot is measured only once it has data; none -> null. */
export function estimateFrom(slots: UsageSlot[], caps: { five: number; week: number }, now: number): UsageEstimate | null {
  if (!slots.length) return null;
  const five = spentIn(slots, FIVE_HOUR_MS, now);
  const week = spentIn(slots, WEEK_MS, now);
  const newest = Math.max(...slots.map((s) => s.start));
  const pct = (usd: number, cap: number): number => Math.min(100, Math.round((usd / cap) * 1000) / 10);
  return {
    source: 'estimate',
    confidence: now - newest <= SLOT_MS ? 'medium' : 'low',
    five_hour_pct: pct(five, caps.five),
    seven_day_pct: pct(week, caps.week),
    five_hour_usd: Math.round(five * 10) / 10,
    seven_day_usd: Math.round(week * 10) / 10,
    data_until: new Date(newest + SLOT_MS).toISOString(),
  };
}

/** Blended tokens per list-price USD when no usage is measured yet (cache-read heavy agent work); setting usage_tokens_per_usd overrides. */
const FALLBACK_TOKENS_PER_USD = 1_500_000;

/** Tokens per list-price USD, measured from the last 30 days of ai_session_usage (every token kind), else the setting/fallback. */
export async function tokensPerUsd(env: Env, now: number): Promise<number> {
  const since = new Date(now - 30 * 24 * HOUR).toISOString().slice(0, 10);
  const row = await env.DB.prepare(
    `SELECT SUM(input_tokens + cache_read + cache_write_5m + cache_write_1h + output_tokens) AS tokens, SUM(list_cost_usd) AS usd
     FROM ai_session_usage WHERE day >= ?`,
  ).bind(since).first<{ tokens: number | null; usd: number | null }>();
  const tokens = Number(row?.tokens ?? 0);
  const usd = Number(row?.usd ?? 0);
  if (usd >= 10 && tokens > 0) return tokens / usd;
  const set = Number(await getSetting(env, 'usage_tokens_per_usd'));
  return Number.isFinite(set) && set > 0 ? set : FALLBACK_TOKENS_PER_USD;
}

/**
 * Tokens still usable right now (an estimate, owner 2026-11-22): the tighter of the two windows' remaining list-price USD
 * (share left x plan capacity) times the measured tokens per USD. A window that has reset counts as fully free.
 */
export async function usableTokens(
  env: Env, plan: ClaudePlan, left: { five: number | null; week: number | null }, now: number,
): Promise<number | null> {
  const caps = await capsFor(env, plan);
  const parts = [left.five === null ? null : (left.five / 100) * caps.five, left.week === null ? null : (left.week / 100) * caps.week]
    .filter((v): v is number => v !== null);
  if (!parts.length) return null;
  return Math.round(Math.min(...parts) * (await tokensPerUsd(env, now)));
}

async function capsFor(env: Env, plan: ClaudePlan): Promise<{ five: number; week: number }> {
  const read = async (suffix: string, fallback: number): Promise<number> => {
    const n = Number(await getSetting(env, `usage_cap_${plan}_${suffix}`));
    return Number.isFinite(n) && n > 0 ? n : fallback;
  };
  return { five: await read('5h', DEFAULT_CAPS[plan].five), week: await read('7d', DEFAULT_CAPS[plan].week) };
}

/** Slots of one account in the last week from ai_session_usage (day + 8-hour slot index 0/8/16 = start hour, UTC). */
export async function usageSlots(env: Env, accountId: string, now: number): Promise<UsageSlot[]> {
  const since = new Date(now - WEEK_MS - SLOT_MS).toISOString().slice(0, 10);
  const { results } = await env.DB.prepare(
    `SELECT day, slot, SUM(list_cost_usd) AS usd FROM ai_session_usage
     WHERE machine = ? AND day >= ? GROUP BY day, slot`,
  ).bind(`cloud-a${accountId}`, since).all<{ day: string; slot: number; usd: number | null }>();
  return (results ?? []).map((r) => ({ start: Date.parse(`${r.day}T00:00:00Z`) + Number(r.slot) * HOUR, usd: Number(r.usd ?? 0) }))
    .filter((s) => Number.isFinite(s.start));
}

export async function estimateAccount(env: Env, accountId: string, plan: ClaudePlan, now: number): Promise<UsageEstimate | null> {
  return estimateFrom(await usageSlots(env, accountId, now), await capsFor(env, plan), now);
}

/**
 * Recent burn of an account's windows in percentage points per hour (RT-1044). Slots are 8 hours wide, so "recent" is the
 * average over the last 5 hours for the 5-hour window and the last 24 hours for the weekly one. The hub keeps only the
 * latest limit reading per account, so successive readings cannot give a rate; the cloud sessions' own usage can.
 */
export interface BurnRate { five_per_hour: number; week_per_hour: number }

/** Pure part: burn from slots and capacities; null without any usage data (the caller falls back to 0 and says so). */
export function burnFrom(slots: UsageSlot[], caps: { five: number; week: number }, now: number): BurnRate | null {
  if (!slots.length) return null;
  const rate = (usd: number, hours: number, cap: number): number => Math.round((usd / hours / cap) * 1000) / 10;
  return {
    five_per_hour: rate(spentIn(slots, FIVE_HOUR_MS, now), 5, caps.five),
    week_per_hour: rate(spentIn(slots, 24 * HOUR, now), 24, caps.week),
  };
}

/** The usage estimate and the recent burn of one account from one read of its slots. */
export async function estimateWithBurn(
  env: Env, accountId: string, plan: ClaudePlan, now: number,
): Promise<{ estimate: UsageEstimate | null; burn: BurnRate | null }> {
  const slots = await usageSlots(env, accountId, now);
  const caps = await capsFor(env, plan);
  return { estimate: estimateFrom(slots, caps, now), burn: burnFrom(slots, caps, now) };
}

/** A real reading younger than this beats an estimate. */
export const REAL_READING_FRESH_MS = 6 * HOUR;

/** The reading to use for an account: the real one while fresh, else the estimate shaped as a reading. */
export function pickReading(real: LimitReading | null, estimate: UsageEstimate | null, now: number): { reading: LimitReading | null; source: 'real' | 'estimate' | 'none' } {
  const readAt = real?.reading_at ? Date.parse(real.reading_at) : Number.NaN;
  if (real && Number.isFinite(readAt) && now - readAt <= REAL_READING_FRESH_MS) return { reading: real, source: 'real' };
  if (estimate) {
    return {
      reading: {
        five_hour_pct: estimate.five_hour_pct, five_hour_resets_at: new Date(now + FIVE_HOUR_MS).toISOString(),
        seven_day_pct: estimate.seven_day_pct, seven_day_resets_at: new Date(now + WEEK_MS).toISOString(),
        reading_at: new Date(now).toISOString(),
      },
      source: 'estimate',
    };
  }
  return real ? { reading: real, source: 'real' } : { reading: null, source: 'none' };
}

/** A usage-limit refusal is the only ground truth the hub gets: keep what it estimated then, to calibrate the caps. */
export async function recordCalibration(env: Env, accountId: string, plan: ClaudePlan, now: number): Promise<void> {
  const est = await estimateAccount(env, accountId, plan, now);
  if (!est) return;
  const at = new Date(now).toISOString();
  await setSetting(env, `usage_calibration_account-${accountId}`, JSON.stringify({ at, plan, five_hour_usd: est.five_hour_usd, seven_day_usd: est.seven_day_usd }), at);
}
