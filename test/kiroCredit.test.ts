import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { Env } from '../src/env';
import {
  KIRO_REPORT_SETTING, KIRO_SURPLUS_SETTING, kiroCreditReport, kiroForecast, runKiroCreditReport, surplusRule,
} from '../src/services/kiroCredit';
import { noticeFor } from '../src/services/hubCalls';
import { setSetting } from '../src/services/settings';
import { testEnv } from './d1';

/** RT-1182 (d, e): slot-0 labelling of ai_usage and the daily Kiro (key 3) credit report with its surplus alert. */
const vn = (local: string): number => Date.parse(`${local}+07:00`);
const DAY = 86_400_000;
const kiroEnv = (): Env => testEnv({ ANTHROPIC_API_KEY: 'k1', ANTHROPIC_API_KEY_3: 'k3' });
const spend = (env: Env, slot: number, usd: number, at: number): Promise<unknown> => env.DB.prepare(
  `INSERT INTO ai_usage (kind, model, fresh_tokens, cache_read, cache_write, output_tokens, cost_usd, list_cost_usd, created_at, key_slot)
   VALUES ('health', 'claude-haiku-5-5', 0, 0, 0, 0, ?, ?, ?, ?)`,
).bind(usd, usd, new Date(at).toISOString(), slot).run();
const collect = () => { const sent: Array<[string, boolean]> = []; return { sent, send: async (m: string, c: boolean) => { sent.push([m, c]); } }; };

describe('slot-0 labelling migration (RT-1182 d)', () => {
  const sql = readFileSync(new URL('../migrations/0142_ai_usage_slot0_label.sql', import.meta.url), 'utf8');
  const raw = (env: Env) => (env.DB as unknown as { raw: { exec(s: string): void } }).raw;

  it('labels only rows written before a second key existed as key 1, and is idempotent', async () => {
    const env = testEnv();
    await spend(env, 0, 1, Date.parse('2026-11-17T17:10:37Z'));
    await spend(env, 0, 2, Date.parse('2026-11-21T11:08:22Z'));
    await spend(env, 0, 4, Date.parse('2026-11-21T11:08:23Z')); // the second key's commit: key 1 or 3 from here on
    await spend(env, 0, 8, Date.parse('2026-11-22T20:00:00Z'));
    await spend(env, 3, 16, Date.parse('2026-11-20T00:00:00Z')); // a tagged row is never touched
    raw(env).exec(sql);
    raw(env).exec(sql);
    const rows = (await env.DB.prepare('SELECT cost_usd, key_slot FROM ai_usage ORDER BY id').all<{ cost_usd: number; key_slot: number }>()).results;
    expect(rows.map((r) => [r.cost_usd, r.key_slot])).toEqual([[1, 1], [2, 1], [4, 0], [8, 0], [16, 3]]);
  });
});

describe('surplus rule setting (RT-1182 e)', () => {
  const now = Date.parse('2026-11-28T00:00:00Z');
  it('defaults to 30 % with no end', () => {
    expect(surplusRule('', now)).toEqual({ pct: 30, until: '', source: 'default' });
    expect(surplusRule('nonsense', now)).toEqual({ pct: 30, until: '', source: 'default' });
    expect(surplusRule('{"pct":0}', now)).toEqual({ pct: 30, until: '', source: 'default' });
  });
  it('applies a stored threshold until its expiry, then the default', () => {
    expect(surplusRule('{"pct":20,"until":"2026-12-01T00:00:00Z"}', now)).toEqual({ pct: 20, until: '2026-12-01T00:00:00Z', source: 'setting' });
    expect(surplusRule('{"pct":20,"until":""}', now)).toEqual({ pct: 20, until: '', source: 'setting' });
    expect(surplusRule('{"pct":20,"until":"2026-11-27T00:00:00Z"}', now)).toEqual({ pct: 30, until: '', source: 'default' });
    expect(surplusRule('{"pct":20,"until":"soon"}', now)).toEqual({ pct: 30, until: '', source: 'default' });
  });
});

describe('Kiro forecast (RT-1182 e)', () => {
  it('projects the recent daily rate over the days left and reports the surplus share', () => {
    const f = kiroForecast({ cap: 200, cycleSpent: 30, todaySpent: 2, recentSpent: 28, recentDays: 7, daysLeft: 4, now: 0 });
    // 4 USD a day: 28 before today, today max(2, 4), then 3 more days.
    expect(f.rateUsd).toBeCloseTo(4);
    expect(f.forecastUsd).toBeCloseTo(28 + 4 + 12);
    expect(f.surplusPct).toBeCloseTo(78);
    expect(f.runsOutAt).toBe('');
  });
  it('names the day the credit runs out when the rate spends it before the reset', () => {
    const f = kiroForecast({ cap: 200, cycleSpent: 150, todaySpent: 10, recentSpent: 140, recentDays: 7, daysLeft: 10, now: 0 });
    expect(f.surplusPct).toBe(0);
    expect(f.runsOutAt).toBe(new Date(2.5 * DAY).toISOString());
  });
});

describe('daily Kiro credit report (RT-1182 e)', () => {
  it('is off without key 3', async () => {
    const { sent, send } = collect();
    expect(await runKiroCreditReport(testEnv({ ANTHROPIC_API_KEY: 'k1' }), vn('2026-11-28T09:00:00'), send)).toBe('off');
    expect(sent).toEqual([]);
  });

  it('reports used and left credit from key 3 rows only, once a Vietnam day after 08:00', async () => {
    const env = kiroEnv();
    const now = vn('2026-11-28T09:00:00');
    for (let d = 1; d <= 7; d++) await spend(env, 3, 2, vn('2026-11-28T03:00:00') - d * DAY);
    await spend(env, 3, 1, vn('2026-11-28T08:30:00'));
    await spend(env, 1, 50, vn('2026-11-28T08:30:00'));
    await spend(env, 0, 0.5, vn('2026-11-27T08:30:00'));
    await spend(env, 3, 99, vn('2026-10-31T12:00:00')); // last cycle (key 3 resets on the 1st)
    const report = await kiroCreditReport(env, now);
    expect(report).toMatchObject({ slot: 3, cap_usd: 200, cap_credits: 10_000, spent_usd: 15, spent_credits: 750, remaining_credits: 9250, days_left: 3, rate_days: 7, unattributed_usd: 0.5 });
    expect(report!.daily_rate_usd).toBeCloseTo(2);
    expect(report!.forecast_usd).toBeCloseTo(14 + 2 + 4);
    expect(report!.surplus_pct).toBeCloseTo(90);
    expect(report!.alert).toBe(true);

    const { sent, send } = collect();
    expect(await runKiroCreditReport(env, vn('2026-11-28T07:59:00'), send)).toBe('not_due');
    expect(await runKiroCreditReport(env, now, send)).toBe('alerted');
    expect(await runKiroCreditReport(env, now + 3_600_000, send)).toBe('not_due');
    expect(sent).toHaveLength(1);
    expect(sent[0]![1]).toBe(true);
    expect(sent[0]![0]).toContain('750/10000 credit');
    expect(sent[0]![0]).toContain('90%');
    const stored = JSON.parse((await env.DB.prepare('SELECT value FROM settings WHERE key = ?').bind(KIRO_REPORT_SETTING).first<string>('value'))!);
    expect(stored.spent_credits).toBe(750);
  });

  it('sends a plain report (no alert) when the forecast surplus is within the threshold', async () => {
    const env = kiroEnv();
    const now = vn('2026-11-28T09:00:00');
    for (let d = 1; d <= 7; d++) await spend(env, 3, 8, vn('2026-11-28T03:00:00') - d * DAY);
    await spend(env, 3, 120, vn('2026-11-10T03:00:00'));
    await setSetting(env, KIRO_SURPLUS_SETTING, JSON.stringify({ pct: 50, until: '' }), new Date(now).toISOString());
    const { sent, send } = collect();
    expect(await runKiroCreditReport(env, now, send)).toBe('ok');
    expect(sent).toHaveLength(1);
    expect(sent[0]![1]).toBe(false);
  });

  it('a surplus reaches the owner as one hub_kiro_credit alert, closed by the next plain report', async () => {
    const env = kiroEnv();
    const now = vn('2026-11-28T09:00:00');
    for (let d = 1; d <= 3; d++) await spend(env, 3, 1, vn('2026-11-28T03:00:00') - d * DAY);
    expect(await runKiroCreditReport(env, now, noticeFor(env, 'kiro_credit'))).toBe('alerted');
    const open = await env.DB.prepare("SELECT playbook, tier, phase, settled_at FROM owner_alerts WHERE dedupe = 'hub:kiro_credit'").all<{ playbook: string; tier: string; phase: string; settled_at: string }>();
    expect(open.results).toEqual([{ playbook: 'hub_kiro_credit', tier: 'owner', phase: 'handling', settled_at: '' }]);
    await spend(env, 3, 190, vn('2026-11-28T10:00:00'));
    expect(await runKiroCreditReport(env, now + DAY, noticeFor(env, 'kiro_credit'))).toBe('ok');
    const after = await env.DB.prepare("SELECT phase FROM owner_alerts WHERE dedupe = 'hub:kiro_credit' ORDER BY id").all<{ phase: string }>();
    expect(after.results.map((r) => r.phase)).toContain('done');
  });

  it('never alerts on the first day of a cycle (no full day to read a rate from)', async () => {
    const env = kiroEnv();
    const { sent, send } = collect();
    expect(await runKiroCreditReport(env, vn('2026-12-01T09:00:00'), send)).toBe('ok');
    expect(sent[0]![1]).toBe(false);
  });
});
