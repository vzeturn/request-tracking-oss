import { describe, expect, it, vi } from 'vitest';
import { burnRates, checkSlo, recordRequest } from '../src/services/slo';
import { testEnv } from './d1';

const NOW = Date.UTC(2026, 10, 20, 12, 0, 30);
async function load(env: ReturnType<typeof testEnv>, total: number, errors: number, ago = 0) {
  for (let i = 0; i < total; i++) await recordRequest(env, NOW - ago, i < errors, false);
}

describe('slo', () => {
  it('computes burn rate as error ratio over the allowed ratio', async () => {
    const env = testEnv();
    await load(env, 100, 5);
    const rates = await burnRates(env, NOW);
    expect(rates[60]).toBeCloseTo(10, 5);
    expect(rates[5]).toBeCloseTo(10, 5);
  });
  it('pages at a high error ratio and stays quiet at a normal one', async () => {
    const quiet = testEnv();
    await load(quiet, 1000, 1);
    const send1 = vi.fn(async () => {});
    await checkSlo(quiet, NOW, send1);
    expect(send1).not.toHaveBeenCalled();
    const hot = testEnv();
    await load(hot, 100, 20);
    const send2 = vi.fn(async () => {});
    await checkSlo(hot, NOW, send2);
    expect(send2).toHaveBeenCalledWith(expect.stringContaining('page'), true);
  });
  it('alerts once per policy per hour', async () => {
    const env = testEnv();
    await load(env, 100, 20);
    const send = vi.fn(async () => {});
    await checkSlo(env, NOW, send);
    const first = send.mock.calls.length;
    await checkSlo(env, NOW + 60_000, send);
    expect(send.mock.calls.length).toBe(first);
  });
  it('prunes rows older than 31 days', async () => {
    const env = testEnv();
    await load(env, 1, 0, 32 * 86_400_000);
    await load(env, 1, 0);
    await checkSlo(env, NOW, vi.fn(async () => {}));
    const row = await env.DB.prepare('SELECT COUNT(*) AS n FROM slo_minutes').first<{ n: number }>();
    expect(row!.n).toBe(1);
  });
  it('stays quiet when the long window has too few requests', async () => {
    const env = testEnv();
    await load(env, 5, 5);
    const send = vi.fn(async () => {});
    await checkSlo(env, NOW, send);
    expect(send).not.toHaveBeenCalled();
  });
  it('prunes even when sending fails', async () => {
    const env = testEnv();
    await load(env, 1, 0, 32 * 86_400_000);
    await load(env, 100, 20);
    await expect(checkSlo(env, NOW, async () => { throw new Error('discord down'); })).rejects.toThrow();
    const row = await env.DB.prepare('SELECT COUNT(*) AS n FROM slo_minutes').first<{ n: number }>();
    expect(row!.n).toBe(1);
  });
});
