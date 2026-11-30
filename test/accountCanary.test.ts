import { afterEach, describe, expect, it, vi } from 'vitest';
import { handleDispatch } from '../src/mcp/dispatch';
import { canaryStatus, enforceAllowed, recordCanary, startCanary } from '../src/services/accountCanary';
import { withAccountConfig } from '../src/services/accountConfig';
import { fireText } from '../src/services/firePrompt';
import { testEnv } from './d1';

afterEach(() => vi.restoreAllMocks());
const NOW = Date.parse('2026-11-25T10:00:00Z');
const twoAccounts = () => testEnv({
  ROUTINE_FIRE_URL: 'https://api.test/f1', ROUTINE_FIRE_TOKEN: 't1', CLOUD_DISPATCH_TOKEN: 'd1',
  ROUTINE_FIRE_URL_2: 'https://api.test/f2', ROUTINE_FIRE_TOKEN_2: 't2', CLOUD_DISPATCH_TOKEN_2: 'd2',
} as never);
const okWake = async (): Promise<{ ok: boolean }> => ({ ok: true });

describe('account canary (RT-1165 E)', () => {
  it('fires one probe per account and allows enforce only when every account passed', async () => {
    const env = await withAccountConfig(twoAccounts());
    const fired: string[] = [];
    const run = await startCanary(env, 'cloud door enforced', NOW, async (t) => { fired.push(`${t.name}:${t.canary}`); return { ok: true }; });
    expect(fired).toHaveLength(2);
    expect(run.verdict).toBe('running');
    expect(run.enforce_allowed).toBe(false);
    await recordCanary(env, 'account-1', { canary_id: run.run_id, ok: true, missing: [] }, NOW + 60_000);
    expect((await canaryStatus(env, NOW + 61_000)).enforce_allowed).toBe(false); // account-2 has not answered
    await recordCanary(env, 'account-2', { canary_id: run.run_id, ok: true }, NOW + 120_000);
    expect(await enforceAllowed(env, NOW + 130_000)).toBe(true);
    expect(await enforceAllowed(env, NOW + 7 * 3_600_000)).toBe(false); // an old run no longer vouches
  });

  it('one failing account, a refused wake or silence blocks enforce', async () => {
    const env = await withAccountConfig(twoAccounts());
    const run = await startCanary(env, 'key change', NOW, okWake);
    await recordCanary(env, 'account-1', { canary_id: run.run_id, ok: true }, NOW + 1000);
    await recordCanary(env, 'account-2', { canary_id: run.run_id, ok: false, missing: ['cloud-door:403'] }, NOW + 2000);
    const failed = await canaryStatus(env, NOW + 3000);
    expect(failed.verdict).toBe('failed');
    expect(failed.accounts.find((a) => a.account === 'account-2')?.missing).toEqual(['cloud-door:403']);
    expect(failed.enforce_allowed).toBe(false);

    const refused = await startCanary(env, 'again', NOW + 10_000, async (t) => ({ ok: t.name === 'account-1' }));
    expect(refused.accounts.find((a) => a.account === 'account-2')?.state).toBe('fire_failed');
    expect(refused.verdict).toBe('failed');

    const silent = await startCanary(env, 'silent', NOW + 20_000, okWake);
    await recordCanary(env, 'account-1', { canary_id: silent.run_id, ok: true }, NOW + 21_000);
    expect((await canaryStatus(env, NOW + 22_000)).verdict).toBe('running');
    const late = await canaryStatus(env, NOW + 20_000 + 46 * 60_000);
    expect(late.verdict).toBe('failed'); // no answer within the grace period
    expect(late.accounts.find((a) => a.account === 'account-2')?.missing).toEqual(['no answer']);
  });

  it('ignores an unknown run id and values that are not names; a result is stored once', async () => {
    const env = await withAccountConfig(twoAccounts());
    const run = await startCanary(env, 'x', NOW, okWake);
    expect(await recordCanary(env, 'account-1', { canary_id: 'ping', ok: true })).toEqual({ stored: false });
    await recordCanary(env, 'account-1', { canary_id: run.run_id, ok: true, missing: ['ghp_' + 'a$(x)'.repeat(3)] }, NOW + 1);
    expect((await canaryStatus(env, NOW + 2)).accounts[0]).toMatchObject({ state: 'passed', missing: [] }); // a non-name value is dropped, never stored
    expect(await recordCanary(env, 'account-1', { canary_id: run.run_id, ok: false }, NOW + 4)).toEqual({ stored: false }); // answered once
  });

  it('an account without a dispatch token is not woken (its prompt would take real work) and blocks enforce', async () => {
    const env = await withAccountConfig(testEnv({
      ROUTINE_FIRE_URL: 'https://api.test/f1', ROUTINE_FIRE_TOKEN: 't1', CLOUD_DISPATCH_TOKEN: 'd1',
      ROUTINE_FIRE_URL_2: 'https://api.test/f2', ROUTINE_FIRE_TOKEN_2: 't2',
    } as never));
    const fired: string[] = [];
    const run = await startCanary(env, 'x', NOW, async (t) => { fired.push(t.name); return { ok: true }; });
    expect(fired).toEqual(['account-1']);
    expect(run.accounts.find((a) => a.account === 'account-2')?.state).toBe('fire_failed');
    expect(run.verdict).toBe('failed');
  });

  it('/mcp/dispatch canary_access answers only an authenticated account', async () => {
    const env = await withAccountConfig(twoAccounts());
    const post = (token: string) => handleDispatch(env, new Request('https://hub/mcp/dispatch', {
      method: 'POST', headers: { Authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: '{"mode":"canary_access"}',
    }), () => undefined);
    expect((await post('wrong')).status).toBe(401);
    expect(await (await post('d1')).json()).toMatchObject({ state: 'access' });
  });

  it('the fire text of a canary names no request and carries RT_CANARY; an unsafe id is dropped', () => {
    const target = { name: 'account-1' as const, url: 'u', token: 't', plan: 'max' as const, sessions: 1, fires: 1, dispatchToken: 'abc' };
    const text = fireText({ ...target, canary: 'cn-abc123x' })!;
    expect(text).toContain("RT_CANARY='cn-abc123x' bash /tmp/rt-lead.sh");
    expect(text).toContain('canary');
    expect(fireText({ ...target, canary: "x'; rm -rf /" })).not.toContain('rm -rf');
  });

  it('/mcp/dispatch records a canary result for the calling account', async () => {
    const env = await withAccountConfig(twoAccounts());
    const run = await startCanary(env, 'door', NOW, okWake);
    const post = (token: string, body: object) => handleDispatch(env, new Request('https://hub/mcp/dispatch', {
      method: 'POST', headers: { Authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body),
    }), () => undefined);
    const res = await post('d2', { mode: 'canary', canary_id: run.run_id, ok: true, missing: [] });
    expect(await res.json()).toMatchObject({ state: 'recorded', stored: true });
    const status = await canaryStatus(env, NOW + 1000);
    expect(status.accounts.find((a) => a.account === 'account-2')?.state).toBe('passed');
    expect(status.accounts.find((a) => a.account === 'account-1')?.state).toBe('fired');
  });
});
