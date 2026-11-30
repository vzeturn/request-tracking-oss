import { beforeEach, describe, expect, it } from 'vitest';
import { failoverFetch, resetKeyRest, setKeyRandom, type ApiKey } from '../src/ai/client';
import { FAIL_LIMIT, isKeyFailure, pausedSlots, PAUSE_MS, recordKeyOutcome, STREAK_WINDOW_MS } from '../src/ai/keyHealth';
import { testEnv } from './d1';

const T0 = Date.parse('2026-11-28T10:00:00Z');

describe('five failures in a row pause a key for 24 h', () => {
  beforeEach(() => { resetKeyRest(); setKeyRandom(() => 0.999); });

  it('classifies key failures (auth, billing, rate limit, 5xx) apart from bad requests', () => {
    for (const s of [401, 402, 403, 429, 500, 529]) expect(isKeyFailure(s)).toBe(true);
    for (const s of [200, 400, 404, 413, 422]) expect(isKeyFailure(s)).toBe(false);
  });

  it('pauses on the 5th consecutive failure, not before', async () => {
    const env = testEnv({});
    for (let i = 1; i < FAIL_LIMIT; i++) await recordKeyOutcome(env, 2, true, T0 + i);
    expect((await pausedSlots(env, T0 + 10)).size).toBe(0);
    await recordKeyOutcome(env, 2, true, T0 + 10);
    const paused = await pausedSlots(env, T0 + 11);
    expect(paused.get(2)).toBe(T0 + 10 + PAUSE_MS);
    expect((await pausedSlots(env, T0 + 10 + PAUSE_MS + 1)).size).toBe(0);
  });

  it('a success in between clears the streak', async () => {
    const env = testEnv({});
    for (let i = 0; i < FAIL_LIMIT - 1; i++) await recordKeyOutcome(env, 1, true, T0 + i);
    await recordKeyOutcome(env, 1, false, T0 + 10);
    await recordKeyOutcome(env, 1, true, T0 + 11);
    expect((await pausedSlots(env, T0 + 12)).size).toBe(0);
  });

  it('failures spread beyond the streak window do not add up', async () => {
    const env = testEnv({});
    for (let i = 0; i < FAIL_LIMIT; i++) await recordKeyOutcome(env, 3, true, T0 + i * (STREAK_WINDOW_MS + 1));
    expect((await pausedSlots(env, T0 + 10 * STREAK_WINDOW_MS)).size).toBe(0);
  });

  it('failoverFetch reports each key outcome and skips a paused key', async () => {
    const seen: Array<[number, boolean]> = [];
    const keys: ApiKey[] = [{ slot: 1, key: 'k1' }, { slot: 2, key: 'k2' }];
    const base = (async (_u: string, init: RequestInit) => {
      const key = new Headers(init.headers).get('x-api-key');
      return key === 'k1' ? new Response('slow', { status: 429 }) : new Response('{}');
    }) as unknown as typeof fetch;
    const hooks = { outcome: async (slot: number, failed: boolean) => { seen.push([slot, failed]); } };
    await failoverFetch(keys, 'main', base, hooks)('https://api/v1/messages', { method: 'POST', body: '{}' });
    expect(seen).toEqual([[1, true], [2, false]]);
    resetKeyRest();
    const used: string[] = [];
    const base2 = (async (_u: string, init: RequestInit) => { used.push(new Headers(init.headers).get('x-api-key')!); return new Response('{}'); }) as unknown as typeof fetch;
    await failoverFetch(keys, 'main', base2, { exhausted: async () => new Map([[1, Date.now() + PAUSE_MS]]) })('https://api/v1/messages', {});
    expect(used).toEqual(['k2']);
  });
});
