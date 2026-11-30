import { describe, expect, it } from 'vitest';
import type { Env } from '../src/env';
import { leanSinceKey, setAccountConfig, withAccountConfig } from '../src/services/accountConfig';
import { isLean } from '../src/services/accountLanes';
import { dispatchBatch, type BatchResult } from '../src/services/batches';
import { CAPSULE_MAX, capsule } from '../src/services/cloudBriefLean';
import { routineMetrics } from '../src/services/routineMetrics';
import { createRequest } from '../src/services/requests';
import { getSetting } from '../src/services/settings';
import { act } from '../src/services/workflow';
import { FEATURE, OWNER, PARTNER, ctxOf, testEnv } from './d1';

/** RT-0858: lean cloud sessions for accounts with `lean` on, and the metrics that judge the pilot. */

const none = () => undefined;
const batchOf = (result: BatchResult) => {
  if (result.state !== 'batch') throw new Error(`expected a batch, got ${result.state}`);
  return result;
};

async function approvedRequest(env: Env): Promise<number> {
  await env.DB.prepare("UPDATE projects SET github = 'example-org/acme-pad-order' WHERE id = 'pad-order'").run();
  const request = await createRequest(ctxOf(env, PARTNER), { ...FEATURE, title: 'Yêu cầu thử phiên gọn' });
  await act(ctxOf(env, OWNER), request.id, 'approve');
  return request.id;
}

describe('lean routine (RT-0858)', () => {
  it('lean is per account, set by set_account_config, and records when it was switched on', async () => {
    const env = testEnv();
    expect(isLean(env, 'account-1')).toBe(false);
    await setAccountConfig(ctxOf(env, OWNER), { account: '1', lean: true }, Date.parse('2026-11-23T10:00:00Z'));
    const live = await withAccountConfig(env);
    expect(isLean(live, 'account-1')).toBe(true);
    expect(isLean(live, 'account-2')).toBe(false);
    expect(isLean(live, '')).toBe(false);
    expect(await getSetting(env, leanSinceKey('account-1'))).toBe('2026-11-23T10:00:00.000Z');
    // switching on again keeps the first switch time
    await setAccountConfig(ctxOf(env, OWNER), { account: '1', lean: true }, Date.parse('2026-11-24T10:00:00Z'));
    expect(await getSetting(env, leanSinceKey('account-1'))).toBe('2026-11-23T10:00:00.000Z');
    await expect(setAccountConfig(ctxOf(env, OWNER), { account: '1', lean: 'yes' })).rejects.toThrow();
    await setAccountConfig(ctxOf(env, OWNER), { account: '1', lean: null });
    expect(isLean(await withAccountConfig(env), 'account-1')).toBe(false);
  });

  it('the capsule never grows past its cap', () => {
    expect(capsule('', '')).toBe('');
    const big = capsule('x'.repeat(10_000), 'y'.repeat(10_000));
    expect(big.length).toBeLessThanOrEqual(CAPSULE_MAX);
    expect(big).toContain('Pre-review and lessons:');
  });

  it('a lean account gets the lean lead brief and lean request briefs; others keep the standard ones', async () => {
    const lean = testEnv({ ROUTINE_LEAN: '1', FILE_LINK_SECRET: 's' } as never);
    await approvedRequest(lean);
    const batch = batchOf(await dispatchBatch(lean, none, Date.now(), undefined, 1, null, 'account-1'));
    expect(batch.lean).toBe(true);
    expect(batch.items[0].brief).toContain('lean session (RT-0858)');
    expect(batch.items[0].brief).toContain('RT_BOOT_PROFILE=lean');
    expect(batch.items[0].brief).not.toContain('main-orchestration');

    const standard = testEnv({ FILE_LINK_SECRET: 's' } as never);
    await approvedRequest(standard);
    const plain = batchOf(await dispatchBatch(standard, none, Date.now(), undefined, 1, null, 'account-1'));
    expect(plain.lean).toBeUndefined();
    expect(plain.items[0].brief).not.toContain('RT_BOOT_PROFILE=lean');
  });

  it('routine_metrics counts sessions, cost and delivered requests per account, before and after lean', async () => {
    const env = testEnv();
    const id = await approvedRequest(env);
    const now = Date.parse('2026-11-23T12:00:00Z');
    await setAccountConfig(ctxOf(env, OWNER), { account: '1', lean: true }, Date.parse('2026-11-22T00:00:00Z'));
    const usage = (session: string, day: string, cost: number) => env.DB.prepare(
      `INSERT INTO ai_session_usage (session_id, day, slot, model, machine, input_tokens, output_tokens, list_cost_usd, received_at)
       VALUES (?, ?, 0, 'claude-sonnet-5-5', 'cloud-a1', 1000, 100, ?, ?)`).bind(session, day, cost, '2026-11-23T00:00:00Z').run();
    await usage('old', '2026-11-21', 4);
    await usage('new', '2026-11-23', 1);
    await env.DB.prepare("INSERT INTO ai_session_requests (session_id, request_id, account, created_at) VALUES ('new', ?, 'account-1', '2026-11-23')").bind(id).run();
    await env.DB.prepare("UPDATE requests SET status = 'delivered' WHERE id = ?").bind(id).run();

    const out = await routineMetrics(env, { days: 7 }, now) as { accounts: Record<string, Record<string, Record<string, unknown>>> };
    const a1 = out.accounts['account-1'];
    expect(a1.window).toMatchObject({ sessions: 2, cost_usd: 5, requests: 1, delivered: 1, cost_per_delivered_usd: 5, tokens_per_session: 1100 });
    expect(a1.before_lean).toMatchObject({ sessions: 1, cost_usd: 4, delivered: 0, cost_per_delivered_usd: null });
    expect(a1.since_lean).toMatchObject({ sessions: 1, cost_usd: 1, delivered: 1, cost_per_session_usd: 1 });
    expect(out.accounts['account-2'].window).toMatchObject({ sessions: 0, cost_usd: 0, cost_per_session_usd: null });
  });

  it('Haiku-only side runs are not sessions; cost is split by model and summed for the cloud (RT-0861)', async () => {
    const env = testEnv();
    const id = await approvedRequest(env);
    const now = Date.parse('2026-11-23T12:00:00Z');
    const usage = (session: string, model: string, cost: number, machine = 'cloud-a2') => env.DB.prepare(
      `INSERT INTO ai_session_usage (session_id, day, slot, model, machine, input_tokens, output_tokens, list_cost_usd, received_at)
       VALUES (?, '2026-11-23', 0, ?, ?, 10, 10, ?, '2026-11-23T00:00:00Z')`).bind(session, model, machine, cost).run();
    await usage('lead', 'claude-sonnet-5-5', 2);
    await usage('lead', 'claude-opus-5-5', 6);
    await usage('side-1', 'claude-haiku-5-5', 0.01);
    await usage('side-2', 'claude-haiku-5-5', 0.01);
    await usage('idle', 'claude-sonnet-5-5', 0.5);
    await usage('other', 'claude-sonnet-5-5', 1, 'cloud-a4');
    await env.DB.prepare("INSERT INTO ai_session_requests (session_id, request_id, account, created_at) VALUES ('lead', ?, 'account-2', '2026-11-23')").bind(id).run();
    await env.DB.prepare("UPDATE requests SET status = 'done' WHERE id = ?").bind(id).run();

    const out = await routineMetrics(env, { days: 7 }, now) as { accounts: Record<string, Record<string, unknown>>; cloud: Record<string, unknown> };
    expect(out.accounts['account-2'].window).toMatchObject({
      sessions: 2, side_runs: 2, idle_sessions: 1, delivered: 1, cost_usd: 8.52, cost_per_session_usd: 4.26,
      cost_by_model: { sonnet: 2.5, opus: 6, haiku: 0.02 },
    });
    expect(out.cloud).toMatchObject({ sessions: 3, side_runs: 2, idle_sessions: 2, delivered: 1, cost_usd: 9.52, cost_by_model: { sonnet: 3.5, opus: 6, haiku: 0.02 } });
  });
});
