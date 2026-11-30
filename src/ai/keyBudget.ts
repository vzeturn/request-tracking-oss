import type { Env } from '../env';
import {
  cycleStart, dayStart, daysLeftInCycle, keyCap, keyResetDay, keyWindows, nextReset, weekStart, type KeyWindows,
} from './keyCycle';

/** One key slot's budget now (RT-0701, ADR 0106). */
export interface KeyBudget {
  slot: number;
  cap: number;
  resetDay: number;
  /** ISO instants: the current cycle's start and the next reset. */
  cycleStart: string;
  resetAt: string;
  daysLeft: number;
  windows: KeyWindows;
  /** The cycle's credit is spent: the key rests until resetAt. */
  exhausted: boolean;
}

/** Rows written before key_slot existed (0) belong to key 1, the hub's only key then. */
const slotsOf = (slot: number): number[] => (slot === 1 ? [0, 1] : [slot]);

/** Spend and windows of each slot, one small query per slot on the (key_slot, created_at) index. */
export async function keyBudgets(env: Env, slots: number[], now: number): Promise<KeyBudget[]> {
  return Promise.all(slots.map(async (slot) => {
    const resetDay = keyResetDay(env, slot);
    const start = cycleStart(now, resetDay);
    const ids = slotsOf(slot);
    const row = await env.DB.prepare(
      `SELECT COALESCE(SUM(cost_usd), 0) AS cycle,
              COALESCE(SUM(CASE WHEN created_at >= ? THEN cost_usd END), 0) AS week,
              COALESCE(SUM(CASE WHEN created_at >= ? THEN cost_usd END), 0) AS day
       FROM ai_usage WHERE key_slot IN (${ids.map(() => '?').join(', ')}) AND created_at >= ?`,
    ).bind(weekStart(now), dayStart(now), ...ids, new Date(start).toISOString()).first<{ cycle: number; week: number; day: number }>();
    const cap = keyCap(env, slot);
    const daysLeft = daysLeftInCycle(now, resetDay);
    const windows = keyWindows(cap, { cycle: row?.cycle ?? 0, week: row?.week ?? 0, day: row?.day ?? 0 }, daysLeft);
    return {
      slot, cap, resetDay, daysLeft, windows,
      cycleStart: new Date(start).toISOString(), resetAt: new Date(nextReset(now, resetDay)).toISOString(),
      exhausted: windows.cycle.spent >= cap,
    };
  }));
}

/** Slots whose cycle is spent, each with the epoch ms at which it resets. */
export async function exhaustedSlots(env: Env, slots: number[], now: number): Promise<Map<number, number>> {
  const budgets = await keyBudgets(env, slots, now);
  return new Map(budgets.filter((b) => b.exhausted).map((b) => [b.slot, Date.parse(b.resetAt)]));
}
