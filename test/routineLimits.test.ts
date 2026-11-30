import { describe, expect, it } from 'vitest';
import type { Env } from '../src/env';
import { readyTargets, usedShare } from '../src/services/accountLanes';
import { fireStandby } from '../src/services/cloudDispatch';
import { readLimitHeaders } from '../src/services/sessionRuntime';
import { createRequest } from '../src/services/requests';
import { act } from '../src/services/workflow';
import { FEATURE, OWNER, ctxOf, testEnv , approveIfPending } from './d1';

// RT-0603: the hub reads each Claude account's usage from its own routine fires, and wakes the account with the most
// quota left first.

const NOW = Date.now();
const H = 3600_000;
const iso = (ms: number) => new Date(ms).toISOString();
const secs = (ms: number) => String(Math.floor(ms / 1000));

const unified = (five: string, week: string): Record<string, string> => ({
  'anthropic-ratelimit-unified-5h-utilization': five, 'anthropic-ratelimit-unified-5h-reset': secs(NOW + 2 * H),
  'anthropic-ratelimit-unified-7d-utilization': week, 'anthropic-ratelimit-unified-7d-reset': secs(NOW + 48 * H),
  'anthropic-ratelimit-unified-status': 'allowed',
});

describe('readLimitHeaders', () => {
  it('turns unified utilization fractions and unix resets into percentages and ISO times', () => {
    const { limits, names } = readLimitHeaders(new Headers({ ...unified('0.42', '0.635'), 'content-type': 'application/json' }));
    expect(limits).toEqual({
      five_hour: { used_percentage: 42, resets_at: new Date(Math.floor((NOW + 2 * H) / 1000) * 1000).toISOString() },
      seven_day: { used_percentage: 63.5, resets_at: new Date(Math.floor((NOW + 48 * H) / 1000) * 1000).toISOString() },
    });
    expect(names).toContain('anthropic-ratelimit-unified-5h-utilization');
    expect(names).not.toContain('content-type');
  });

  it('has no usage without utilization headers, and ignores values that are not numbers', () => {
    expect(readLimitHeaders(new Headers({ 'content-type': 'application/json' }))).toEqual({ limits: null, names: [] });
    expect(readLimitHeaders(new Headers({ 'anthropic-ratelimit-unified-5h-utilization': 'high' })).limits).toBeNull();
    expect(readLimitHeaders(new Headers({ 'anthropic-ratelimit-unified-7d-utilization': '-1' })).limits).toBeNull();
  });

  it('reads utilization as a fraction, so an account over its window reads 100, and drops reset times that are not plausible', () => {
    const { limits } = readLimitHeaders(new Headers({
      'anthropic-ratelimit-unified-5h-utilization': '1.03', 'anthropic-ratelimit-unified-5h-reset': '1e20',
      'anthropic-ratelimit-unified-7d-utilization': '0.01', 'anthropic-ratelimit-unified-7d-reset': String(NOW + 48 * H), // ms, not s
    }));
    expect(limits?.five_hour).toEqual({ used_percentage: 100, resets_at: null });
    expect(limits?.seven_day).toEqual({ used_percentage: 1, resets_at: null });
  });
});

describe('usedShare', () => {
  const base = { five_hour_resets_at: iso(NOW + H), seven_day_resets_at: iso(NOW + 24 * H), reading_at: iso(NOW - 60_000) };
  it('is the higher live window, and a window that has reset counts as 0', () => {
    expect(usedShare({ ...base, five_hour_pct: 30, seven_day_pct: 70 }, NOW)).toBe(70);
    expect(usedShare({ ...base, five_hour_pct: 80, seven_day_pct: 20, five_hour_resets_at: iso(NOW - 1) }, NOW)).toBe(20);
    expect(usedShare(null, NOW)).toBeNull();
    expect(usedShare({ ...base, five_hour_pct: null, seven_day_pct: null }, NOW)).toBeNull();
  });
});

type Raw = { exec: (sql: string) => void };
const env = (): Env => testEnv({
  ROUTINE_FIRE_URL: 'https://fire.example/1', ROUTINE_FIRE_TOKEN: 't1',
  ROUTINE_FIRE_URL_2: 'https://fire.example/2', ROUTINE_FIRE_TOKEN_2: 't2',
  CLOUD_DISPATCH_TOKEN: 'd1', CLOUD_DISPATCH_TOKEN_2: 'd2',
});
const put = (e: Env, account: string, five: number, week: number) => (e.DB as unknown as { raw: Raw }).raw.exec(
  `INSERT INTO claude_accounts (account, five_hour_pct, five_hour_resets_at, seven_day_pct, seven_day_resets_at, reading_at, machine, updated_at)
   VALUES ('${account}', ${five}, '${iso(NOW + 2 * H)}', ${week}, '${iso(NOW + 48 * H)}', '${iso(NOW - 60_000)}', 'hub', '${iso(NOW)}')`);

describe('readyTargets order (accountLanes uses the readings)', () => {
  it('puts the account with more quota left first', async () => {
    const e = env();
    put(e, '1', 70, 50);
    put(e, '2', 10, 30);
    expect((await readyTargets(e, NOW)).map((t) => t.name)).toEqual(['account-2', 'account-1']);
  });

  it('keeps configuration order without readings, and an unread account after a read one', async () => {
    expect((await readyTargets(env(), NOW)).map((t) => t.name)).toEqual(['account-1', 'account-2']);
    const e = env();
    put(e, '2', 60, 60);
    expect((await readyTargets(e, NOW)).map((t) => t.name)).toEqual(['account-2', 'account-1']);
  });
});

describe('fireStandby stores the usage a fire answer reports', () => {
  async function withWork(e: Env): Promise<void> {
    await e.DB.prepare("INSERT INTO settings (key, value, updated_at) VALUES ('dispatch_tuning', '{\"min_queue_to_wake\":1}', '2026-01-01T00:00:00Z')").run(); // RT-1044: one request wakes
    await e.DB.prepare("UPDATE projects SET github = 'example-org/acme-pad-order' WHERE id = 'pad-order'").run();
    const made = await createRequest(ctxOf(e, OWNER), FEATURE);
    await approveIfPending(ctxOf(e, OWNER), made.id);
  }

  it('records a hub reading per fired account with percentages only, never the fire token', async () => {
    const e = env();
    await withWork(e);
    const now = Date.now();
    const fetcher = (async (url: string) => new Response('{}', {
      status: 200, headers: url.endsWith('/1') ? unified('0.2', '0.5') : unified('0.6', '0.1'),
    })) as unknown as typeof fetch;
    expect(await fireStandby(e, now, fetcher)).toBe('fired');
    const { results } = await e.DB.prepare('SELECT * FROM claude_accounts ORDER BY account').all<Record<string, unknown>>();
    expect(results.length).toBeGreaterThan(0);
    for (const row of results) {
      expect(row.machine).toBe('hub');
      expect(row.reading_at).toBe(iso(now));
      expect(JSON.stringify(row)).not.toMatch(/t1|t2|d1|d2/);
    }
    const one = results.find((row) => row.account === '1');
    expect(one).toBeDefined();
    expect([one?.five_hour_pct, one?.seven_day_pct]).toEqual([20, 50]);
  });

  it('stores nothing when the fire answer has no usage headers', async () => {
    const e = env();
    await withWork(e);
    const now = Date.now();
    const fetcher = (async () => new Response('{}', { status: 200 })) as unknown as typeof fetch;
    expect(await fireStandby(e, now, fetcher)).toBe('fired');
    const { results } = await e.DB.prepare('SELECT account FROM claude_accounts WHERE reading_at IS NOT NULL').all();
    expect(results).toEqual([]);
  });

  it('keeps the usage a refused (429) answer reports, and the account still cools down', async () => {
    const e = env();
    await withWork(e);
    const now = Date.now();
    const fetcher = (async () => new Response('limit', { status: 429, headers: { ...unified('1', '0.97'), 'retry-after': '600' } })) as unknown as typeof fetch;
    await fireStandby(e, now, fetcher).catch(() => 'failed');
    const row = await e.DB.prepare("SELECT five_hour_pct, seven_day_pct, machine FROM claude_accounts WHERE account = '1'").first<Record<string, unknown>>();
    expect(row).toMatchObject({ five_hour_pct: 100, seven_day_pct: 97, machine: 'hub' });
    expect(await readyTargets(e, now)).not.toContainEqual(expect.objectContaining({ name: 'account-1' }));
  });
});
