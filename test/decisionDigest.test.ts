import { describe, expect, it } from 'vitest';
import { digestText, runDecisionDigest } from '../src/services/decisionDigest';
import { isLoop, waitFingerprint } from '../src/services/ownerWaits';
import { createRequest } from '../src/services/requests';
import { FEATURE, OWNER, ctxOf, testEnv } from './d1';

const NOW = Date.parse('2026-11-25T01:00:00Z');

async function withDecision() {
  const env = testEnv();
  const created = await createRequest(ctxOf(env, OWNER), FEATURE);
  const id = Number((created as { id: number }).id);
  await env.DB.prepare("INSERT INTO events (request_id, actor, actor_kind, kind, detail, created_at) VALUES (?, 'AI hub', 'agent', 'owner_wait_auto_answered', ?, ?)")
    .bind(id, `${waitFingerprint('Chọn cách chia việc')}|tự quyết`, new Date(NOW - 3600_000).toISOString()).run();
  return { env, id };
}

describe('daily decision digest (RT-1048)', () => {
  it('formats nothing for an empty day and a bounded list otherwise', () => {
    expect(digestText([])).toBe('');
    const text = digestText(Array.from({ length: 30 }, (_, i) => ({ code: `RT-${i}`, text: 'x' })));
    expect(text).toContain('30 việc');
    expect(text).toContain('và 5 quyết định khác');
  });
  it('posts once per day, only with decisions, and marks the day sent only after the post worked', async () => {
    const { env } = await withDecision();
    const sent: string[] = [];
    await expect(runDecisionDigest(env, NOW, async () => { throw new Error('discord down'); })).rejects.toThrow('discord down');
    expect(await runDecisionDigest(env, NOW, async (t) => { sent.push(t); })).toBe(1);
    expect(await runDecisionDigest(env, NOW + 3600_000, async (t) => { sent.push(t); })).toBe(0);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain('tự quyết');
  });
  it('says nothing when the AI decided nothing', async () => {
    const env = testEnv();
    expect(await runDecisionDigest(env, NOW, async () => { throw new Error('must not post'); })).toBe(0);
  });
  it('treats only the same question repeated as a loop', async () => {
    const { env, id } = await withDecision();
    const ctx = ctxOf(env, OWNER);
    expect(await isLoop(ctx, id, waitFingerprint('Chọn cách chia việc'), NOW)).toBe(false);
    await env.DB.prepare("INSERT INTO events (request_id, actor, actor_kind, kind, detail, created_at) VALUES (?, 'AI hub', 'agent', 'owner_wait_auto_answered', ?, ?)")
      .bind(id, `${waitFingerprint('Chọn cách chia việc')}|A`, new Date(NOW - 1000).toISOString()).run();
    expect(await isLoop(ctx, id, waitFingerprint('Chọn cách chia việc 2'), NOW)).toBe(true);
    expect(await isLoop(ctx, id, waitFingerprint('Chuyện hoàn toàn khác'), NOW)).toBe(false);
  });
});
