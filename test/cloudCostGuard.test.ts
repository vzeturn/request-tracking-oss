import { describe, expect, it } from 'vitest';
import { cloudCostFindings, DAY_CAP_SETTING, DAY_CAP_USD, dayCapUsd, opusLedSessions } from '../src/services/cloudCostGuard';
import { setSetting } from '../src/services/settings';
import { testEnv } from './d1';

const ROUTINE = { ROUTINE_FIRE_URL_3: 'https://api.test/fire-3', ROUTINE_FIRE_TOKEN_3: 'three', CLOUD_DISPATCH_TOKEN_3: 'd3', CLOUD_DISPATCH_TOKEN: 'd1' };

describe('cloud cost guard (RT-0793)', () => {
  it('flags an expensive session and a model the account is not enabled for', async () => {
    const env = testEnv(ROUTINE as never);
    const at = new Date().toISOString();
    const put = (session: string, machine: string, model: string, usd: number) => env.DB.prepare(
      `INSERT INTO ai_session_usage (session_id, day, slot, model, machine, input_tokens, cache_read, cache_write_5m, cache_write_1h, output_tokens, list_cost_usd, received_at)
       VALUES (?, ?, 0, ?, ?, 0, 0, 0, 0, 0, ?, ?)`).bind(session, at.slice(0, 10), model, machine, usd, at).run();
    await put('s-heavy-0001', 'cloud-a3', 'claude-opus-5-5', 9);
    await put('s-light-0002', 'cloud-a1', 'claude-sonnet-5-5', 1);
    const findings = await cloudCostFindings(env, Date.now());
    expect(findings.map((f) => f.key).sort()).toEqual(['cloud_cost_session', 'cloud_lead_opus', 'cloud_model_off_config']);
    expect(findings.find((f) => f.key === 'cloud_model_off_config')?.detail).toContain('account-3:opus');
    expect(findings.find((f) => f.key === 'cloud_lead_opus')?.detail).toContain('cloud-a3 1 phiên $9');
  });

  it('day cap follows the runtime setting until it expires (RT-1000)', async () => {
    const env = testEnv(ROUTINE as never);
    const now = Date.parse('2026-11-24T05:00:00Z');
    expect(await dayCapUsd(env, now)).toBe(DAY_CAP_USD);
    await setSetting(env, DAY_CAP_SETTING, JSON.stringify({ usd: 600, until: '2026-12-01T00:00:00Z' }), new Date(now).toISOString());
    expect(await dayCapUsd(env, now)).toBe(600);
    expect(await dayCapUsd(env, Date.parse('2026-12-02T00:00:00Z'))).toBe(DAY_CAP_USD);
    await setSetting(env, DAY_CAP_SETTING, 'not json', new Date(now).toISOString());
    expect(await dayCapUsd(env, now)).toBe(DAY_CAP_USD);
  });

  it('an Opus subagent inside a Sonnet session is not an Opus lead (RT-0861)', () => {
    const rows = [
      { session_id: 'mixed', machine: 'cloud-a2', model: 'claude-sonnet-5-5', usd: 2 },
      { session_id: 'mixed', machine: 'cloud-a2', model: 'claude-opus-5-5', usd: 6 },
      { session_id: 'tiny', machine: 'cloud-a2', model: 'claude-opus-5-5', usd: 0.2 },
      { session_id: 'led', machine: 'cloud-a4', model: 'claude-opus-5-5', usd: 3 },
      { session_id: 'led', machine: 'cloud-a4', model: 'claude-haiku-5-5', usd: 0.01 },
    ];
    expect(opusLedSessions(rows).map((s) => s.session_id)).toEqual(['led']);
  });
});
