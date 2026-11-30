import type { Env } from '../env';

/**
 * Per-key AI budget cycles (RT-0701, ADR 0106). Every API key slot has its own monthly credit and the day of the month
 * its credit restarts, in Vietnam time (UTC+7). Pure functions only: the spend comes from ai_usage (keyBudget.ts).
 */

/** Monthly credit (USD) per key slot: key 1 200, key 2 100, key 3 (Kiro, 10 000 credits × 0.02 USD) 200. */
export const KEY_MONTHLY_USD: Readonly<Record<number, number>> = { 1: 200, 2: 100, 3: 200 };
/** Day of the month (1–28, Vietnam time) each slot's cycle restarts. */
export const KEY_RESET_DAY: Readonly<Record<number, number>> = { 1: 12, 2: 1, 3: 1 };
/** Headroom of the week and the day over an even split of what is left in the cycle; the cycle stays the hard total. */
export const KEY_WEEK_SLACK = 1.5;
export const KEY_DAY_SLACK = 2;

/** The owner's day runs on Vietnam time (UTC+7). */
export const DAY_OFFSET_MS = 7 * 3_600_000;
export const DAY_MS = 86_400_000;

const positive = (value: string | undefined, fallback: number): number => (Number(value) > 0 ? Number(value) : fallback);

/** Monthly credit of one key slot: AI_KEY_USD_<slot> when set, else KEY_MONTHLY_USD. */
export const keyCap = (env: Env, slot: number): number =>
  positive(env[`AI_KEY_USD_${slot}` as 'AI_KEY_USD_1'], KEY_MONTHLY_USD[slot] ?? 0);

/** Reset day of one key slot: AI_KEY_RESET_DAY_<slot> when it is a whole day 1–28, else KEY_RESET_DAY (or the 1st). */
export function keyResetDay(env: Env, slot: number): number {
  const raw = Number(env[`AI_KEY_RESET_DAY_${slot}` as 'AI_KEY_RESET_DAY_1']);
  return Number.isInteger(raw) && raw >= 1 && raw <= 28 ? raw : KEY_RESET_DAY[slot] ?? 1;
}

/** UTC instant at which the local day containing `now` began. */
export function dayStart(now: number): string {
  const local = new Date(now + DAY_OFFSET_MS).toISOString().slice(0, 10);
  return new Date(Date.parse(`${local}T00:00:00.000Z`) - DAY_OFFSET_MS).toISOString();
}

/** UTC instant at which the local week (Monday) containing `now` began. */
export function weekStart(now: number): string {
  const day = Date.parse(dayStart(now));
  const weekday = (new Date(day + DAY_OFFSET_MS).getUTCDay() + 6) % 7; // Monday = 0
  return new Date(day - weekday * DAY_MS).toISOString();
}

/** UTC instant at which the local month containing `now` began. */
export function monthStart(now: number): string {
  const local = new Date(now + DAY_OFFSET_MS).toISOString().slice(0, 7);
  return new Date(Date.parse(`${local}-01T00:00:00.000Z`) - DAY_OFFSET_MS).toISOString();
}

/** Epoch ms of the most recent local midnight on `resetDay` at or before `now` (the current cycle's start). */
export function cycleStart(now: number, resetDay: number): number {
  const local = new Date(now + DAY_OFFSET_MS);
  const month = local.getUTCDate() < resetDay ? local.getUTCMonth() - 1 : local.getUTCMonth();
  return Date.UTC(local.getUTCFullYear(), month, resetDay) - DAY_OFFSET_MS; // Date.UTC rolls month -1 into last year
}

/** Epoch ms at which the cycle containing `now` ends and the next one starts. */
export function nextReset(now: number, resetDay: number): number {
  const start = new Date(cycleStart(now, resetDay) + DAY_OFFSET_MS);
  return Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + 1, resetDay) - DAY_OFFSET_MS;
}

/** Local days left in the cycle, today included (1 on the last day). */
export const daysLeftInCycle = (now: number, resetDay: number): number =>
  Math.max(1, Math.round((nextReset(now, resetDay) - Date.parse(dayStart(now))) / DAY_MS));

/** What one key spent: in its whole current cycle, in the part of this week inside it, and today. */
export interface KeySpend { cycle: number; week: number; day: number }
export interface KeyWindow { spent: number; limit: number }
export interface KeyWindows { day: KeyWindow; week: KeyWindow; cycle: KeyWindow }

/**
 * A key's windows. What was left when the window began is spread over the days left in the cycle, with slack: the day
 * gets KEY_DAY_SLACK × an even day, the week 7 × KEY_WEEK_SLACK × an even day. Neither may exceed what was left, so a
 * window within its limit can never push the cycle past its cap.
 */
export function keyWindows(cap: number, spent: KeySpend, daysLeft: number): KeyWindows {
  const days = Math.max(1, daysLeft);
  const leftBefore = (window: number): number => Math.max(0, cap - (spent.cycle - window));
  const dayRoom = leftBefore(spent.day);
  const weekRoom = leftBefore(spent.week);
  return {
    day: { spent: spent.day, limit: Math.min(dayRoom, (dayRoom / days) * KEY_DAY_SLACK) },
    week: { spent: spent.week, limit: Math.min(weekRoom, (weekRoom / days) * 7 * KEY_WEEK_SLACK) },
    cycle: { spent: spent.cycle, limit: cap },
  };
}
