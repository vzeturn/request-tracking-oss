import { describe, expect, it } from 'vitest';
import type { Env } from '../src/env';
import { isSilent, MEASURE_PROBE_GAP_MS, MEASURE_STALE_MS, readyTargets } from '../src/services/accountLanes';
import { fireStandby } from '../src/services/cloudDispatch';
import { dueMeasureProbes } from '../src/services/measureProbe';
import { testEnv } from './d1';

// Owner 2026-11-22: an account that sends no limit reading is out of dispatch; the hub asks it to measure once an hour.

const NOW = Date.now();
const H = 3600_000;
const iso = (ms: number) => new Date(ms).toISOString();
const TWO = { ROUTINE_FIRE_URL_2: 'https://api.test/fire-2', ROUTINE_FIRE_TOKEN_2: 'two', CLOUD_DISPATCH_TOKEN: 'd', CLOUD_DISPATCH_TOKEN_2: 'dispatch-2' };
const ONE = { ROUTINE_FIRE_URL: 'https://api.test/fire-1', ROUTINE_FIRE_TOKEN: 'one' };
type Raw = { exec: (sql: string) => void };

async function gated(): Promise<Env> {
  const env = testEnv({ ...ONE, ...TWO } as never);
  await env.DB.prepare("DELETE FROM settings WHERE key = 'measure_gate'").run();
  return env;
}
const reading = (env: Env, account: string, at: number) => (env.DB as unknown as { raw: Raw }).raw.exec(
  `INSERT INTO claude_accounts (account, five_hour_pct, five_hour_resets_at, seven_day_pct, seven_day_resets_at, reading_at, machine, updated_at)
   VALUES ('${account}', 10, '${iso(NOW + 2 * H)}', 20, '${iso(NOW + 48 * H)}', '${iso(at)}', 'cloud-a${account}', '${iso(NOW)}')`);
function recorder() {
  const urls: string[] = [];
  const fetcher = (async (url: string) => { urls.push(url); return new Response('{}'); }) as unknown as typeof fetch;
  return { urls, fetcher };
}

describe('silent accounts', () => {
  it('treats no reading and an old reading as silent, a recent one as live', () => {
    expect(isSilent(null, NOW)).toBe(true);
    expect(isSilent({ reading_at: iso(NOW - MEASURE_STALE_MS - 1) }, NOW)).toBe(true);
    expect(isSilent({ reading_at: iso(NOW - MEASURE_STALE_MS + 60_000) }, NOW)).toBe(false);
  });

  it('keeps an account without a fresh reading out of the ready targets until it reports', async () => {
    const env = await gated();
    expect(await readyTargets(env, NOW)).toEqual([]);
    reading(env, '1', NOW - 60_000);
    expect((await readyTargets(env, NOW)).map((t) => t.name)).toEqual(['account-1']);
    expect((await readyTargets(env, NOW + MEASURE_STALE_MS + H)).map((t) => t.name)).toEqual([]);
  });

  it('the setting measure_gate = off lets every account work again', async () => {
    const env = await gated();
    await env.DB.prepare("INSERT INTO settings (key, value, updated_at) VALUES ('measure_gate', 'off', ?)").bind(iso(NOW)).run();
    expect((await readyTargets(env, NOW)).length).toBe(2);
  });

  it('asks each silent account once an hour, never a reporting one', async () => {
    const env = await gated();
    reading(env, '2', NOW - 60_000);
    const { urls, fetcher } = recorder();
    expect(await fireStandby(env, NOW, fetcher)).toBe('idle');
    expect(urls).toEqual(['https://api.test/fire-1']);
    expect(await fireStandby(env, NOW + 30 * 60_000, fetcher)).toBe('idle'); // inside the hour: not asked again
    expect(urls.length).toBe(1);
    expect((await dueMeasureProbes(env, NOW + MEASURE_PROBE_GAP_MS + 1000)).map((t) => t.name)).toContain('account-1');
  });
});

describe('probe failure report', () => {
  it('keeps why a session could not measure, without storing a reading', async () => {
    const { ingestClaudeLimits } = await import('../src/services/claudeAccounts');
    const { getSetting } = await import('../src/services/settings');
    const env = testEnv();
    expect(await ingestClaudeLimits(env, { account: '3', probe_error: 'exit 1; stderr: not logged in' })).toEqual({ stored: false, reason: 'probe_failed' });
    expect(await getSetting(env, 'limits_probe_error_3')).toContain('not logged in');
  });
});
