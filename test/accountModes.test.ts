import { describe, expect, it } from 'vitest';
import { readyTargets } from '../src/services/accountLanes';
import { allModes, modeOf, setAccountMode } from '../src/services/accountModes';
import { OWNER, ctxOf, testEnv } from './d1';

// RT-0678: an account paused by the owner is not woken and gets no new batch; resuming or an elapsed `until` brings it back.

const NOW = Date.now();
const iso = (ms: number) => new Date(ms).toISOString();
const TWO = { ROUTINE_FIRE_URL_2: 'https://api.test/fire-2', ROUTINE_FIRE_TOKEN_2: 'two' };
const ONE = { ROUTINE_FIRE_URL: 'https://api.test/fire-1', ROUTINE_FIRE_TOKEN: 'one' };

describe('account modes', () => {
  it('pauses an account out of the ready targets and logs it', async () => {
    const env = testEnv({ ...ONE, ...TWO } as never);
    expect((await readyTargets(env, NOW)).map((t) => t.name)).toContain('account-2');
    await setAccountMode(ctxOf(env, OWNER), { account: '2', mode: 'paused', reason: 'để dành token' }, NOW);
    expect((await readyTargets(env, NOW)).map((t) => t.name)).toEqual(['account-1']);
    const log = await env.DB.prepare('SELECT account, mode, reason FROM account_mode_log').all();
    expect(log.results).toEqual([{ account: 'account-2', mode: 'paused', reason: 'để dành token' }]);
  });

  it('resumes on active and when until has passed', async () => {
    const env = testEnv({ ...ONE, ...TWO } as never);
    await setAccountMode(ctxOf(env, OWNER), { account: '2', mode: 'paused', until: iso(NOW + 3_600_000), reason: 'nghỉ một giờ' }, NOW);
    expect((await modeOf(env, 'account-2', NOW)).mode).toBe('paused');
    expect((await modeOf(env, 'account-2', NOW + 3_700_000)).mode).toBe('active');
    await setAccountMode(ctxOf(env, OWNER), { account: '2', mode: 'active' }, NOW + 1000);
    expect((await readyTargets(env, NOW + 2000)).map((t) => t.name)).toContain('account-2');
    expect((await allModes(env, NOW))['account-2']?.mode).toBe('active');
  });

  it('refuses a pause without a reason or an unknown account', async () => {
    const env = testEnv({ ...ONE, ...TWO } as never);
    await expect(setAccountMode(ctxOf(env, OWNER), { account: '2', mode: 'paused' }, NOW)).rejects.toThrow();
    await expect(setAccountMode(ctxOf(env, OWNER), { account: '9', mode: 'paused', reason: 'không có' }, NOW)).rejects.toThrow();
  });
});
