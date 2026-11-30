import { describe, expect, it } from 'vitest';
import { exhaustedSlots, keyBudgets } from '../src/ai/keyBudget';
import {
  cycleStart, daysLeftInCycle, keyCap, keyResetDay, keyWindows, nextReset, KEY_DAY_SLACK, KEY_MONTHLY_USD,
} from '../src/ai/keyCycle';
import { usageOf } from '../src/ai/usage';
import type { Env } from '../src/env';
import { dailyBudget, keyBudgetViews, recordUsage } from '../src/services/aiusage';
import { testEnv } from './d1';

/** A Vietnam-time wall clock (UTC+7) as epoch ms. */
const vn = (local: string): number => Date.parse(`${local}+07:00`);
const iso = (ms: number): string => new Date(ms).toISOString();

describe('key cycles (RT-0701)', () => {
  it('defaults: key 1 200 USD from the 12th, key 2 100 and key 3 200 from the 1st', () => {
    const env = {} as Env;
    expect([1, 2, 3].map((s) => [keyCap(env, s), keyResetDay(env, s)])).toEqual([[200, 12], [100, 1], [200, 1]]);
    expect(KEY_MONTHLY_USD).toEqual({ 1: 200, 2: 100, 3: 200 });
    const set = { AI_KEY_USD_2: '80', AI_KEY_RESET_DAY_2: '15', AI_KEY_RESET_DAY_3: '31', AI_KEY_RESET_DAY_1: '0' } as unknown as Env;
    expect([keyCap(set, 2), keyResetDay(set, 2), keyResetDay(set, 3), keyResetDay(set, 1)]).toEqual([80, 15, 1, 12]);
  });

  it('starts the cycle at local midnight of the most recent reset day', () => {
    expect(iso(cycleStart(vn('2026-11-22T10:00:00'), 12))).toBe('2026-11-11T17:00:00.000Z');
    expect(iso(cycleStart(vn('2026-11-12T00:00:00'), 12))).toBe('2026-11-11T17:00:00.000Z');
    // One minute before the reset (local) still belongs to the previous cycle.
    expect(iso(cycleStart(vn('2026-11-11T23:59:00'), 12))).toBe('2026-10-11T17:00:00.000Z');
    // Reset day after today: the cycle began last month, across the year boundary too.
    expect(iso(cycleStart(vn('2026-01-05T08:00:00'), 12))).toBe('2025-12-11T17:00:00.000Z');
    expect(iso(nextReset(vn('2026-01-05T08:00:00'), 12))).toBe('2026-01-11T17:00:00.000Z');
    expect(iso(nextReset(vn('2026-12-20T08:00:00'), 12))).toBe('2027-01-11T17:00:00.000Z');
  });

  it('counts the days left with the month lengths', () => {
    // Reset on the 1st: 28 days in February, 31 in March (today included).
    expect(daysLeftInCycle(vn('2026-02-01T09:00:00'), 1)).toBe(28);
    expect(daysLeftInCycle(vn('2028-02-01T09:00:00'), 1)).toBe(29);
    expect(daysLeftInCycle(vn('2026-03-01T00:00:00'), 1)).toBe(31);
    expect(daysLeftInCycle(vn('2026-03-31T23:59:00'), 1)).toBe(1);
    // Reset on the 28th across February: 28 Jan → 28 Feb is 31 days.
    expect(daysLeftInCycle(vn('2026-01-28T12:00:00'), 28)).toBe(31);
    expect(daysLeftInCycle(vn('2026-02-27T12:00:00'), 28)).toBe(1);
  });

  it('spreads what is left over the days left, with slack for the day and the week', () => {
    const w = keyWindows(200, { cycle: 50, week: 10, day: 0 }, 15);
    expect(w.day.limit).toBeCloseTo((150 / 15) * KEY_DAY_SLACK);
    expect(w.week.limit).toBeCloseTo(((160 / 15) * 7) * 1.5);
    expect(w.cycle).toEqual({ spent: 50, limit: 200 });
  });

  it('slack never lets a window push the cycle past its cap', () => {
    for (const days of [1, 2, 3, 7, 30]) {
      for (const cycle of [0, 50, 180, 199.9, 200, 250]) {
        const spent = { cycle, week: Math.min(cycle, 20), day: Math.min(cycle, 5) };
        const w = keyWindows(200, spent, days);
        // Spent before the window + its limit never exceeds the cap (nor what was already spent past it).
        expect(cycle - spent.day + w.day.limit).toBeLessThanOrEqual(Math.max(200, cycle - spent.day) + 1e-9);
        expect(cycle - spent.week + w.week.limit).toBeLessThanOrEqual(Math.max(200, cycle - spent.week) + 1e-9);
        expect(w.day.limit).toBeGreaterThanOrEqual(0);
      }
    }
  });
});

describe('per-key budget from ai_usage (RT-0701)', () => {
  const spend = (env: Env, usd: number, slot?: number): Promise<void> =>
    recordUsage(env, 'triage', { ...usageOf('claude-sonnet-5-5', { input_tokens: 0, output_tokens: Math.round(usd * 100_000) }), ...(slot === undefined ? {} : { keySlot: slot }) });

  it('stores the serving slot; rows without one count to key 1', async () => {
    const env = testEnv({ ANTHROPIC_API_KEY: 'k1', ANTHROPIC_API_KEY_2: 'k2' });
    await spend(env, 3);
    await spend(env, 2, 1);
    await spend(env, 5, 2);
    const slots = await env.DB.prepare('SELECT key_slot FROM ai_usage ORDER BY id').all<{ key_slot: number }>();
    expect(slots.results.map((r) => r.key_slot)).toEqual([0, 1, 2]);
    const [one, two] = await keyBudgets(env, [1, 2], Date.now());
    expect(one!.windows.cycle.spent).toBeCloseTo(5);
    expect(two!.windows.cycle.spent).toBeCloseTo(5);
    const views = await keyBudgetViews(env, Date.now());
    expect(views.map((v) => [v.slot, v.cap_usd, v.remaining_usd, v.reset_day])).toEqual([[1, 200, 195, 12], [2, 100, 95, 1]]);
    expect(Date.parse(views[0]!.reset_at)).toBeGreaterThan(Date.now());
  });

  it('a spent key is exhausted until its reset; the hub budget is the sum of what the keys have left', async () => {
    const env = testEnv({ ANTHROPIC_API_KEY: 'k1', ANTHROPIC_API_KEY_2: 'k2', AI_KEY_USD_2: '4' });
    await spend(env, 4.5, 2);
    const now = Date.now();
    const spent = await exhaustedSlots(env, [1, 2], now);
    expect([...spent.keys()]).toEqual([2]);
    expect(spent.get(2)).toBe(nextReset(now, 1));
    const budget = await dailyBudget(env, 'triage', now);
    expect(budget.ok).toBe(true); // key 1 still has its cycle
    const only2 = testEnv({ ANTHROPIC_API_KEY_2: 'k2', AI_KEY_USD_2: '4' });
    await spend(only2, 4.5, 2);
    expect(await dailyBudget(only2, 'triage', now)).toMatchObject({ ok: false });
    expect((await dailyBudget({ ...only2, AI_BUDGET_OFF: '1' }, 'triage', now)).ok).toBe(true);
  });
});
