import { describe, expect, it } from 'vitest';
import type { Env } from '../../src/env';
import { createRequest } from '../../src/services/requests';
import {
  F4_SETTING, f4Config, ledgerRow, parseVariants, pickWinner, rankCompare, winVsRouting, withCompare, type VariantResult,
} from '../../src/services/compareRun';
import { AGENT, FEATURE, OWNER, PARTNER, ctxOf, testEnv } from '../d1';

/** F4 (RT-1538): compare mode, the same brief on 2-3 model variants, the winner picked by the rubric. */

const NOW = Date.parse('2026-11-29T10:00:00Z');
const UNTIL = '2026-12-31T00:00:00Z';

const result = (variant: string, over: Partial<VariantResult> = {}): VariantResult =>
  ({ variant, testsGreen: true, diffLines: 100, costUsd: 1, seconds: 600, ...over });

async function setFlag(env: Env, value: unknown) {
  await env.DB.prepare('INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .bind(F4_SETTING, typeof value === 'string' ? value : JSON.stringify(value), new Date(NOW).toISOString()).run();
}

async function setup() {
  const env = testEnv();
  const made = await createRequest(ctxOf(env, PARTNER), { ...FEATURE, title: 'Việc so sánh mô hình' });
  return { env, id: made.id };
}

describe('pickWinner (F4 rubric)', () => {
  it('pickWinner_prefers_green_then_smaller_diff_then_cheaper', () => {
    const red = result('opus/xhigh', { testsGreen: false, diffLines: 10, costUsd: 0.1 });
    const big = result('opus/high', { diffLines: 300, costUsd: 0.5 });
    const small = result('sonnet/high', { diffLines: 120, costUsd: 2 });
    const smallCheap = result('sonnet/medium', { diffLines: 120, costUsd: 0.8 });
    expect(pickWinner([red, big, small]).variant).toBe('sonnet/high');
    expect(pickWinner([red, big, small, smallCheap]).variant).toBe('sonnet/medium');
    expect(pickWinner([red, big]).variant).toBe('opus/high');
    // Same tests, diff and cost: the faster one, then the name, so the pick never depends on input order.
    const slow = result('opus/high', { seconds: 900 });
    const fast = result('sonnet/high', { seconds: 300 });
    expect(pickWinner([slow, fast]).variant).toBe('sonnet/high');
    expect(pickWinner([fast, slow]).variant).toBe('sonnet/high');
  });

  it('failed_variant_does_not_block', () => {
    const timedOut = result('opus/high', { testsGreen: false, diffLines: 0, costUsd: 0, seconds: 10800, failed: 'timeout' });
    const green = result('sonnet/medium', { diffLines: 400, costUsd: 3 });
    expect(pickWinner([timedOut, green]).variant).toBe('sonnet/medium');
    // Every variant failed: the least bad still comes out (the request is never blocked), a red run before a failed one.
    const red = result('sonnet/high', { testsGreen: false, diffLines: 50 });
    expect(pickWinner([timedOut, red]).variant).toBe('sonnet/high');
    expect(pickWinner([timedOut]).variant).toBe('opus/high');
  });

  it('a green variant that changed nothing ranks after one that did the work', () => {
    const empty = result('sonnet/low', { diffLines: 0, costUsd: 0.05 });
    const work = result('sonnet/medium', { diffLines: 80 });
    expect(pickWinner([empty, work]).variant).toBe('sonnet/medium');
  });

  it('refuses an empty list', () => {
    expect(() => pickWinner([])).toThrow();
  });
});

describe('parseVariants', () => {
  it('keeps 2-3 distinct model/effort pairs and refuses anything else', () => {
    expect(parseVariants(['opus/high', 'sonnet/medium'])).toEqual(['opus/high', 'sonnet/medium']);
    expect(parseVariants([' Opus/High ', 'sonnet/medium', 'sonnet/xhigh'])).toEqual(['opus/high', 'sonnet/medium', 'sonnet/xhigh']);
    expect(parseVariants(['opus/high'])).toEqual([]);
    expect(parseVariants(['opus/high', 'opus/high'])).toEqual([]);
    expect(parseVariants(['opus/high', 'sonnet/medium', 'sonnet/low', 'sonnet/high'])).toEqual([]);
    expect(parseVariants(['gpt/high', 'sonnet/medium'])).toEqual([]);
    expect(parseVariants(['opus/max', 'sonnet/medium'])).toEqual([]);
    expect(parseVariants('opus/high,sonnet/medium')).toEqual([]);
  });
});

describe('orca_f4_enabled flag', () => {
  it('is off by default, off when past its expiry, unreadable or not enabled', async () => {
    const { env } = await setup();
    expect(await f4Config(env, NOW)).toBeNull();
    await setFlag(env, { enabled: true, until: '2026-11-29T09:59:59Z', requests: {} });
    expect(await f4Config(env, NOW)).toBeNull();
    await setFlag(env, { enabled: false, until: UNTIL, requests: {} });
    expect(await f4Config(env, NOW)).toBeNull();
    await setFlag(env, '{not json');
    expect(await f4Config(env, NOW)).toBeNull();
    await setFlag(env, { enabled: true, until: UNTIL });
    expect(await f4Config(env, NOW)).toMatchObject({ until: UNTIL, dailyCap: 1 });
  });

  it('clamps the daily cap to 1-3 (one compare a day by default)', async () => {
    const { env } = await setup();
    await setFlag(env, { enabled: true, until: UNTIL, daily_cap: 9 });
    expect((await f4Config(env, NOW))?.dailyCap).toBe(3);
    await setFlag(env, { enabled: true, until: UNTIL, daily_cap: 0 });
    expect((await f4Config(env, NOW))?.dailyCap).toBe(1);
  });
});

describe('withCompare (list_requests hint)', () => {
  it('adds the compare hint only for staff, only while on, only to opted-in requests', async () => {
    const { env, id } = await setup();
    const other = (await createRequest(ctxOf(env, PARTNER), { ...FEATURE, title: 'Việc thường' })).id;
    const list = [{ id }, { id: other }];
    expect(await withCompare(ctxOf(env, OWNER), list, NOW)).toEqual(list);
    await setFlag(env, { enabled: true, until: UNTIL, requests: { [`RT-${String(id).padStart(4, '0')}`]: ['opus/high', 'sonnet/medium'] } });
    const shown = await withCompare(ctxOf(env, AGENT), list, NOW);
    expect(shown[0]).toEqual({ id, compare: { variants: ['opus/high', 'sonnet/medium'], daily_cap: 1, until: UNTIL } });
    expect(shown[1]).toEqual({ id: other });
    expect(await withCompare(ctxOf(env, PARTNER), list, NOW)).toEqual(list);
    await setFlag(env, { enabled: true, until: UNTIL, requests: { [String(id)]: ['opus/high'] } });
    expect((await withCompare(ctxOf(env, AGENT), list, NOW))[0]).toEqual({ id });
  });
});

describe('rankCompare (report_compare)', () => {
  it('ranks the reported variants and returns the table and the ledger row', async () => {
    const { env, id } = await setup();
    const out = await rankCompare(ctxOf(env, AGENT), {
      id,
      results: [
        { variant: 'opus/high', tests_green: true, diff_lines: 210, cost_usd: 2.4, seconds: 1500 },
        { variant: 'sonnet/medium', tests_green: true, diff_lines: 140, cost_usd: 0.9, seconds: 1200 },
        { variant: 'sonnet/low', tests_green: false, diff_lines: 0, cost_usd: 0, seconds: 10800, failed: 'timeout' },
      ],
    }, NOW);
    expect(out.winner.variant).toBe('sonnet/medium');
    expect(out.ranked.map((r) => r.variant)).toEqual(['sonnet/medium', 'opus/high', 'sonnet/low']);
    expect(out.table).toContain('| sonnet/medium | xanh | 140 | 0.90 | 20 | thắng |');
    expect(out.table).toContain('| sonnet/low | lỗi: timeout | 0 | 0.00 | 180 | thua |');
    expect(out.ledger_row.startsWith('| 2026-11-29 | pad-order · RT-')).toBe(true);
    expect(out.ledger_row).toContain('| Compare mode (Orca F4), 3 variants | sonnet/medium |');
    expect(out.baseline).toBeNull();
    expect(out.win).toBe('n/a');
    expect(out.ledger_row).toContain('routing pick unknown; F4 win: n/a');
  });

  it('judges the win against the variant the current routing would have used', async () => {
    const { env, id } = await setup();
    const results = [
      { variant: 'opus/high', tests_green: true, diff_lines: 210, cost_usd: 2.4, seconds: 1500 },
      { variant: 'sonnet/medium', tests_green: true, diff_lines: 140, cost_usd: 0.9, seconds: 1200 },
    ];
    const won = await rankCompare(ctxOf(env, AGENT), { id, results, baseline: 'opus/high' }, NOW);
    expect(won.baseline).toBe('opus/high');
    expect(won.win).toBe('yes');
    expect(won.ledger_row).toContain('routing pick opus/high; F4 win: yes');
    const lost = await rankCompare(ctxOf(env, AGENT), { id, results, baseline: 'sonnet/medium' }, NOW);
    expect(lost.win).toBe('no');
    // A baseline that is not a string is ignored, never a reason to lose the run's outcome.
    const odd = await rankCompare(ctxOf(env, AGENT), { id, results, baseline: 42 }, NOW);
    expect(odd.baseline).toBeNull();
    expect(odd.win).toBe('n/a');
  });

  it('is staff only and refuses a malformed report', async () => {
    const { env, id } = await setup();
    const one = { variant: 'opus/high', tests_green: true, diff_lines: 1, cost_usd: 1, seconds: 1 };
    await expect(rankCompare(ctxOf(env, PARTNER), { id, results: [one] }, NOW)).rejects.toThrow();
    await expect(rankCompare(ctxOf(env, AGENT), { id, results: [] }, NOW)).rejects.toThrow();
    await expect(rankCompare(ctxOf(env, AGENT), { id, results: [one, one, one, one] }, NOW)).rejects.toThrow();
    await expect(rankCompare(ctxOf(env, AGENT), { id, results: [{ ...one, diff_lines: -1 }] }, NOW)).rejects.toThrow();
    await expect(rankCompare(ctxOf(env, AGENT), { id: 99999, results: [one] }, NOW)).rejects.toThrow();
  });
});

describe('winVsRouting (ADR 0166 removal condition)', () => {
  const pick = result('opus/high', { costUsd: 2.4 });
  const cheap = result('sonnet/medium', { costUsd: 0.9 });

  it('is a win when the winner is green and cheaper than the routing pick', () => {
    expect(winVsRouting([cheap, pick], cheap, 'opus/high')).toBe('yes');
    expect(winVsRouting([cheap, pick], cheap, ' Opus/High ')).toBe('yes');
  });

  it('is no win when the routing pick itself won, the winner is dearer or not green', () => {
    expect(winVsRouting([pick, cheap], pick, 'opus/high')).toBe('no');
    const dear = result('sonnet/high', { costUsd: 3 });
    expect(winVsRouting([dear, pick], dear, 'opus/high')).toBe('no');
    const red = result('sonnet/medium', { testsGreen: false, costUsd: 0.5 });
    expect(winVsRouting([red, pick], red, 'opus/high')).toBe('no');
    const failed = result('sonnet/medium', { testsGreen: false, costUsd: 0, failed: 'timeout' });
    expect(winVsRouting([failed], failed, 'sonnet/medium')).toBe('no');
  });

  it('cannot judge without the routing pick among the variants or without both costs', () => {
    expect(winVsRouting([cheap, pick], cheap)).toBe('n/a');
    expect(winVsRouting([cheap, pick], cheap, 'opus/xhigh')).toBe('n/a');
    const unpriced = result('opus/high', { costUsd: 0 });
    expect(winVsRouting([cheap, unpriced], cheap, 'opus/high')).toBe('n/a');
  });
});

describe('ledgerRow', () => {
  it('escapes pipes and keeps one line', () => {
    const row = ledgerRow('2026-11-29', 'a|b', 'RT-0001', [result('opus/high', { failed: 'x|y\nz' })], result('opus/high'));
    expect(row.split('\n')).toHaveLength(1);
    expect(row).toContain('a/b');
    expect(row).not.toContain('x|y');
  });
});
