import { setDispatchTuning } from '../src/services/dispatchTuning';
import { describe, expect, it } from 'vitest';
import { decisionCardsEnabled } from '../src/discord/api';
import { dispatchBatch, deliverBlock, recordReview } from '../src/services/batches';
import { cloudDeliverGap } from '../src/services/cloudQuality';
import { createRequest } from '../src/services/requests';
import { GATES, gateOfTier } from '../src/services/workRouting';
import { act } from '../src/services/workflow';
import { AGENT, FEATURE, OWNER, PARTNER, ctxOf, testEnv } from './d1';

// Owner 2026-11-23: the gates of a request follow its tier; simple work has none, risky work has all.

describe('gates by tier', () => {
  it('has no review, tests or evidence for light work and everything for critical work', () => {
    expect(GATES.light).toEqual({ review_rounds: 0, tests: false, evidence: false });
    expect(gateOfTier('critical')).toEqual({ review_rounds: 3, tests: true, evidence: true });
    expect(gateOfTier('standard').review_rounds).toBe(1);
    expect(gateOfTier(undefined)).toEqual(GATES.standard);
  });

  it('delivers light work with a verification line alone, but never with a red test run', () => {
    expect(cloudDeliverGap({ verification: 'Mở trang, thấy chữ mới' }, GATES.light)).toBe('');
    expect(cloudDeliverGap({ verification: 'x' }, GATES.standard)).toContain('kiểm thử');
    expect(cloudDeliverGap({ verification: 'x', tests: { command: 'pnpm test', passed: 3, failed: 1 } }, GATES.light)).toContain('lỗi');
    expect(cloudDeliverGap({}, GATES.light)).toContain('verification');
  });

  it('lets a light request in a batch be delivered without a review, and parks only after review_rounds_before_owner failed rounds (RT-0937)', async () => {
    const env = testEnv({ FILE_LINK_SECRET: 'test-secret', CLOUD_DISPATCH_TOKEN: 'dispatch-secret' } as never);
    await env.DB.prepare("UPDATE projects SET github = 'example-org/acme-pad-order' WHERE id = 'pad-order'").run();
    const made = await createRequest(ctxOf(env, PARTNER), { ...FEATURE, title: 'Sửa chữ nút lưu', description: 'Đổi chữ trên nút cho đúng.' });
    await act(ctxOf(env, OWNER), made.id, 'approve');
    const batch = await dispatchBatch(env, () => undefined);
    if (batch.state !== 'batch') throw new Error('expected a batch');
    await env.DB.prepare("UPDATE work_routes SET tier = 'standard' WHERE request_id = ?").bind(made.id).run();
    expect(await deliverBlock(env, made.id)).toContain('record_review');
    const failed = await recordReview(ctxOf(env, AGENT), made.id, { verdict: 'fail', rounds: 1, findings: 'thiếu kiểm tra' });
    expect(failed).not.toHaveProperty('park_for_owner'); // a fail is the AI's to fix, not the owner's
    expect(await recordReview(ctxOf(env, AGENT), made.id, { verdict: 'fail', rounds: 2, findings: 'vẫn thiếu' })).not.toHaveProperty('park_for_owner');
    expect(await recordReview(ctxOf(env, AGENT), made.id, { verdict: 'fail', rounds: 3, findings: 'vẫn thiếu' })).toMatchObject({ escalate: expect.stringContaining('do not ask the owner') });
    expect(await recordReview(ctxOf(env, AGENT), made.id, { verdict: 'fail', rounds: 5, findings: 'vẫn thiếu' })).not.toHaveProperty('park_for_owner');
    expect(await recordReview(ctxOf(env, AGENT), made.id, { verdict: 'fail', rounds: 6, findings: 'vẫn thiếu' })).toMatchObject({ park_for_owner: true });
    await setDispatchTuning(ctxOf(env, OWNER), { review_rounds_before_owner: 1 });
    expect(await recordReview(ctxOf(env, AGENT), made.id, { verdict: 'fail', rounds: 1, findings: 'thiếu' })).toMatchObject({ escalate: expect.any(String) });
    await env.DB.prepare("UPDATE work_routes SET tier = 'light' WHERE request_id = ?").bind(made.id).run();
    expect(await deliverBlock(env, made.id)).toBe('');
  });
});

describe('Discord carries only decision cards (ADR 0116)', () => {
  it('posts them with the bot token and a channel, and DISCORD_DECISIONS=off silences them', () => {
    const secrets = { DISCORD_BOT_TOKEN: 't', DISCORD_CHANNEL_ID: 'c' };
    expect(decisionCardsEnabled(testEnv(secrets as never))).toBe(true);
    expect(decisionCardsEnabled(testEnv({ DISCORD_BOT_TOKEN: 't', DISCORD_OWNER_CHANNEL_ID: 'o' } as never))).toBe(true);
    expect(decisionCardsEnabled(testEnv({ ...secrets, DISCORD_DECISIONS: 'off' } as never))).toBe(false);
    expect(decisionCardsEnabled(testEnv({ DISCORD_CHANNEL_ID: 'c' } as never))).toBe(false);
  });
});
