import { describe, expect, it } from 'vitest';
import { callTool, TOOLS } from '../src/mcp/tools';
import { setAccountConfig, withAccountConfig } from '../src/services/accountConfig';
import { fireTargets } from '../src/services/accountLanes';
import { DEFAULT_TUNING, loadTuning, parseTuning, setDispatchTuning } from '../src/services/dispatchTuning';
import { AGENT, OWNER, PARTNER, ctxOf, testEnv } from './d1';

/** RT-0898: dispatch knobs and per-account caps are settings, changed without a deploy. */
describe('dispatch tuning (RT-0898)', () => {
  it('falls back to the defaults for missing, broken or out-of-range fields', () => {
    expect(parseTuning(undefined)).toEqual(DEFAULT_TUNING);
    expect(parseTuning('{oops')).toEqual(DEFAULT_TUNING);
    expect(parseTuning(JSON.stringify({ sessions_per_project: 0, aged_minutes: 30 }))).toMatchObject({ sessions_per_project: 6, aged_minutes: 30 });
  });

  it('is set by the owner, read back, reset with null and refused to others', async () => {
    const env = testEnv();
    await expect(setDispatchTuning(ctxOf(env, PARTNER), { sessions_per_project: 8 })).rejects.toThrow();
    await expect(setDispatchTuning(ctxOf(env, OWNER), { bogus: 1 })).rejects.toThrow(/bogus/);
    await expect(setDispatchTuning(ctxOf(env, OWNER), { sessions_per_project: 999 })).rejects.toThrow(/sessions_per_project/);
    await setDispatchTuning(ctxOf(env, OWNER), { sessions_per_project: 8, plan_capacity: { max: { sessions: 10, fires: 5 } } });
    expect(await loadTuning(env)).toMatchObject({ sessions_per_project: 8, plan_capacity: { max: { sessions: 10, fires: 5 }, pro: DEFAULT_TUNING.plan_capacity.pro } });
    await setDispatchTuning(ctxOf(env, OWNER), { sessions_per_project: null });
    expect((await loadTuning(env)).sessions_per_project).toBe(DEFAULT_TUNING.sessions_per_project);
  });

  it('per-account sessions/fires/cap_until reach the fire targets through withAccountConfig', async () => {
    const env = testEnv({ ROUTINE_FIRE_URL: 'https://api.test/f1', ROUTINE_FIRE_TOKEN: 't1' } as never);
    await expect(setAccountConfig(ctxOf(env, OWNER), { account: '1', sessions: 12, cap_until: 'tomorrow' })).rejects.toThrow(/cap_until/);
    await setAccountConfig(ctxOf(env, OWNER), { account: '1', sessions: 12, fires: 6, cap_until: '2999-01-01T23:59:59+07:00' });
    expect(fireTargets(await withAccountConfig(env)).find((t) => t.name === 'account-1')).toMatchObject({ sessions: 12, fires: 6 });
    await setAccountConfig(ctxOf(env, OWNER), { account: '1', cap_until: '2000-01-01T00:00:00Z' });
    expect(fireTargets(await withAccountConfig(env)).find((t) => t.name === 'account-1')).toMatchObject(DEFAULT_TUNING.plan_capacity.max);
  });

  it('batch_silent_minutes is set through the MCP tool, read back by the tuning parser and range-checked (RT-0894)', async () => {
    const env = testEnv();
    const tool = TOOLS.find((t) => t.name === 'set_dispatch_tuning');
    const field = ((tool?.inputSchema as { properties: Record<string, Record<string, unknown>> }).properties).batch_silent_minutes;
    expect(field).toMatchObject({ minimum: 10, maximum: 1440 });
    const ctx = ctxOf(env, AGENT);
    expect(await callTool(env, ctx, 'set_dispatch_tuning', { batch_silent_minutes: 240 })).not.toHaveProperty('isError');
    expect((await loadTuning(env)).batch_silent_minutes).toBe(240);
    expect(await callTool(env, ctx, 'set_dispatch_tuning', { batch_silent_minutes: 5 })).toMatchObject({ isError: true });
    expect((await loadTuning(env)).batch_silent_minutes).toBe(240);
    await callTool(env, ctx, 'set_dispatch_tuning', { batch_silent_minutes: null });
    expect((await loadTuning(env)).batch_silent_minutes).toBe(DEFAULT_TUNING.batch_silent_minutes);
  });
});
