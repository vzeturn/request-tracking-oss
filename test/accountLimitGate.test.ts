import { describe, expect, it } from 'vitest';
import type { Env } from '../src/env';
import { assessTargets, DEFAULT_STOPS, laneOrgs, limitHold, parseStops, readyTargets, type LimitReading } from '../src/services/accountLanes';
import { handleDispatch } from '../src/mcp/dispatch';
import { testEnv } from './d1';

// Owner 2026-11-26 (RT-1304): every account stops taking work at 5-hour >= 90 % and at weekly >= 98 %; the setting
// account_stop_pct tunes the gates (and can bring back a weekly reserve window).

const NOW = Date.parse('2026-11-21T15:00:00Z');
const H = 3600_000;
const iso = (ms: number) => new Date(ms).toISOString();
const reading = (over: Partial<LimitReading> = {}): LimitReading => ({
  five_hour_pct: 40, five_hour_resets_at: iso(NOW + 2 * H),
  seven_day_pct: 60, seven_day_resets_at: iso(NOW + 48 * H),
  reading_at: iso(NOW - 5 * 60_000),
  ...over,
});

describe('limitHold', () => {
  it('lets an account below both gates work', () => {
    expect(limitHold(reading(), NOW)).toBeNull();
    expect(limitHold(null, NOW)).toBeNull();
    expect(limitHold(reading({ five_hour_pct: 89.9, seven_day_pct: 97.9 }), NOW)).toBeNull();
  });

  it('holds at 5-hour >= 90 % until the 5-hour reset, and lets go once it has reset', () => {
    expect(limitHold(reading({ five_hour_pct: 90 }), NOW)).toEqual({ reason: 'five_hour', pct: 90, until: iso(NOW + 2 * H) });
    expect(limitHold(reading({ five_hour_pct: 100, five_hour_resets_at: iso(NOW - 60_000) }), NOW)).toBeNull();
  });

  it('a 5-hour reading without a reset time counts only while it is younger than five hours', () => {
    expect(limitHold(reading({ five_hour_pct: 100, five_hour_resets_at: null }), NOW)?.reason).toBe('five_hour');
    expect(limitHold(reading({ five_hour_pct: 100, five_hour_resets_at: null, reading_at: iso(NOW - 6 * H) }), NOW)).toBeNull();
  });

  it('holds at weekly >= 98 % until the weekly reset', () => {
    expect(limitHold(reading({ seven_day_pct: 98 }), NOW)).toEqual({ reason: 'weekly', pct: 98, until: iso(NOW + 48 * H) });
    expect(limitHold(reading({ seven_day_pct: 99, seven_day_resets_at: iso(NOW + 3 * H) }), NOW)?.reason).toBe('weekly');
    expect(limitHold(reading({ seven_day_pct: 99, seven_day_resets_at: iso(NOW - H) }), NOW)).toBeNull();
  });

  it('reads the gates from the setting over the defaults and ignores bad values', () => {
    expect(parseStops('')).toEqual(DEFAULT_STOPS);
    expect(parseStops('{"weekly": 95, "five_hour": 500, "weekly_reserve_hours": 6}')).toEqual({ ...DEFAULT_STOPS, weekly: 95, weekly_reserve_hours: 6 });
    const old = parseStops('{"weekly": 95, "weekly_reserve_hours": 6}');
    expect(limitHold(reading({ seven_day_pct: 95 }), NOW, old)).toEqual({ reason: 'weekly', pct: 95, until: iso(NOW + 42 * H) });
    expect(limitHold(reading({ seven_day_pct: 97, seven_day_resets_at: iso(NOW + 6 * H) }), NOW, old)).toBeNull();
  });

  it('the 5-hour gate still holds inside the weekly reserve window', () => {
    expect(limitHold(reading({ five_hour_pct: 95, seven_day_pct: 99, seven_day_resets_at: iso(NOW + 3 * H) }), NOW)?.reason).toBe('five_hour');
  });
});

describe('readyTargets with usage gates', () => {
  type Raw = { exec: (sql: string) => void };
  const env = (): Env => testEnv({
    ROUTINE_FIRE_URL: 'https://fire.example/1', ROUTINE_FIRE_TOKEN: 't1',
    ROUTINE_FIRE_URL_2: 'https://fire.example/2', ROUTINE_FIRE_TOKEN_2: 't2',
    CLOUD_DISPATCH_TOKEN: 'd1', CLOUD_DISPATCH_TOKEN_2: 'd2',
  });
  const put = (e: Env, account: string, five: number, week: number) => (e.DB as unknown as { raw: Raw }).raw.exec(
    `INSERT INTO claude_accounts (account, five_hour_pct, five_hour_resets_at, seven_day_pct, seven_day_resets_at, reading_at, machine, updated_at)
     VALUES ('${account}', ${five}, '${iso(NOW + 2 * H)}', ${week}, '${iso(NOW + 48 * H)}', '${iso(NOW - 60_000)}', 'cloud', '${iso(NOW)}')`);

  it('skips a held account and gives its lane to the other one', async () => {
    const e = env();
    put(e, '2', 100, 50);
    put(e, '1', 30, 50);
    expect((await readyTargets(e, NOW)).map((t) => t.name)).toEqual(['account-1']);
    expect(await laneOrgs(e, 'account-1', NOW)).toBeNull();
  });

  it('wakes nobody when both accounts are held', async () => {
    const e = env();
    put(e, '1', 30, 98);
    put(e, '2', 91, 10);
    expect(await readyTargets(e, NOW)).toEqual([]);
  });

  it('the dispatch door hands a held account no work and no wait, so its running sessions end', async () => {
    const e = env();
    const t = Date.now(); // the door reads the real clock
    (e.DB as unknown as { raw: Raw }).raw.exec(
      `INSERT INTO claude_accounts (account, five_hour_pct, five_hour_resets_at, seven_day_pct, seven_day_resets_at, reading_at, machine, updated_at)
       VALUES ('1', 30, '${iso(t + 2 * H)}', 98, '${iso(t + 48 * H)}', '${iso(t - 60_000)}', 'cloud', '${iso(t)}')`);
    const post = (token: string) => handleDispatch(e, new Request('https://rt.test/mcp/dispatch', {
      method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: JSON.stringify({ project_id: 'p1', wait: true }),
    }), () => undefined);
    const held = await (await post('d1')).json() as { state: string; reason?: string; wait_seconds?: number };
    expect(held.state).toBe('idle');
    expect(held.reason).toContain('98% weekly');
    expect(held.wait_seconds).toBeUndefined();
    const free = await (await post('d2')).json() as { reason?: string };
    expect(free.reason ?? '').not.toContain('held');
  });
});

describe('readyTargets with the priority policy and the hourly wake cap (RT-0939)', () => {
  type Raw = { exec: (sql: string) => void };
  const env = (): Env => testEnv({
    ROUTINE_FIRE_URL: 'https://fire.example/1', ROUTINE_FIRE_TOKEN: 't1',
    ROUTINE_FIRE_URL_2: 'https://fire.example/2', ROUTINE_FIRE_TOKEN_2: 't2',
    CLOUD_DISPATCH_TOKEN: 'd1', CLOUD_DISPATCH_TOKEN_2: 'd2',
  });
  const exec = (e: Env, sql: string) => (e.DB as unknown as { raw: Raw }).raw.exec(sql);
  const setup = (e: Env) => {
    for (const id of ['1', '2']) {
      exec(e, `INSERT INTO claude_accounts (account, five_hour_pct, five_hour_resets_at, seven_day_pct, seven_day_resets_at, reading_at, machine, updated_at)
        VALUES ('${id}', 20, '${iso(NOW + 2 * H)}', 20, '${iso(NOW + 48 * H)}', '${iso(NOW - 60_000)}', 'cloud', '${iso(NOW)}')`);
    }
    exec(e, `INSERT INTO settings (key, value, updated_at) VALUES ('dispatch_policy', 'priority', '${iso(NOW)}'), ('dispatch_order', '2,1', '${iso(NOW)}')`);
  };
  const wakes = (e: Env, account: string, n: number) => exec(e,
    `INSERT INTO settings (key, value, updated_at) VALUES ('standby_wakes_${account}', '${JSON.stringify(Array.from({ length: n }, (_, i) => NOW - 60_000 - i))}', '${iso(NOW)}')`);

  it('keeps the fallback account out while the first account still has wakes this hour', async () => {
    const e = env();
    setup(e);
    wakes(e, 'account-2', 10);
    expect((await readyTargets(e, NOW)).map((t) => t.name)).toEqual(['account-2']);
  });

  it('hands work to the fallback once the first account holds its session cap (RT-1304)', async () => {
    const e = env();
    setup(e);
    expect((await assessTargets(e, NOW, { full: new Set(['account-2']) })).ready.map((t) => t.name)).toEqual(['account-1', 'account-2']);
    expect((await assessTargets(e, NOW, { full: new Set() })).ready.map((t) => t.name)).toEqual(['account-2']);
  });

  it('hands work to the fallback once the first account spent its hourly wakes', async () => {
    const e = env();
    setup(e);
    wakes(e, 'account-2', 25);
    expect((await readyTargets(e, NOW)).map((t) => t.name)).toEqual(['account-1', 'account-2']);
  });
});
