import { describe, expect, it } from 'vitest';
import type { BatchClient, BatchItem, BatchOutcome, BatchState } from '../src/ai/batch';
import { askParams } from '../src/ai/healthCheck';
import type { OpsClient, OpsResponse } from '../src/ai/opsAgent';
import { cachedSystem } from '../src/ai/promptCache';
import { BATCH_RATE, batchUsageOf, usageOf } from '../src/ai/usage';
import { z } from 'zod';
import { ACCEPTOR } from '../src/services/aiLoop';
import { BATCH_SETTING, batchKindsOf, pollBatches } from '../src/services/aiBatch';
import { CURSOR_KEY, finishBatchedLesson, runLessons } from '../src/services/lessons';
import { createRequest } from '../src/services/requests';
import { getSetting, setSetting } from '../src/services/settings';
import { act } from '../src/services/workflow';
import { FEATURE, OWNER, PARTNER, ctxOf, testEnv } from './d1';

/** RT-1689 (ADR 0177): prompt caching of ask() and the Message Batch path of the lesson book. */

const NOW = Date.parse('2026-11-21T10:00:00Z');
const AT = new Date(NOW).toISOString();
const MODEL = 'claude-haiku-5-5';
const RAW = { input_tokens: 800, output_tokens: 120, cache_read_input_tokens: 2_000 };

const lesson = (pattern: string) => ({
  pattern, title: 'Bàn giao thiếu ảnh trước/sau', cause: 'Phiên không chụp ảnh.', rule: 'Chụp ảnh trước và sau khi sửa UI.', target: 'rule',
});

/** Hand fake of the synchronous client: counts calls, answers in order. */
function fakeClient(answers: unknown[]): OpsClient & { calls: number } {
  const client = {
    calls: 0,
    beta: { messages: { create: async () => {
      client.calls += 1;
      return { stop_reason: 'end_turn', usage: { input_tokens: 800, output_tokens: 120 }, content: [{ type: 'text', text: JSON.stringify(answers.shift()) }] } as unknown as OpsResponse;
    } } },
  };
  return client as OpsClient & { calls: number };
}

/** Hand fake of the Message Batches port. */
class FakeBatches implements BatchClient {
  slot = 2;
  created: BatchItem[][] = [];
  state: BatchState = 'in_progress';
  outcomes: BatchOutcome[] = [];
  refuse = false;
  async create(items: BatchItem[]) {
    if (this.refuse) throw new Error('batch api down');
    this.created.push(items);
    return { id: `msgbatch_${this.created.length}`, state: 'in_progress' as const };
  }
  async retrieve(id: string) { return { id, state: this.state }; }
  async results() { return this.outcomes; }
}

const succeeded = (customId: string, answer: unknown): BatchOutcome => ({
  customId, type: 'succeeded',
  response: { model: MODEL, stop_reason: 'end_turn', usage: RAW, content: [{ type: 'text', text: JSON.stringify(answer) }] },
});

async function setup(batch = 'lesson') {
  const env = testEnv({ FILE_LINK_SECRET: 'test-secret' } as never);
  await env.DB.prepare(`INSERT INTO projects (id, name, org, description, repo_path, cost_project_id, active, sort, created_at)
    VALUES ('request-tracking', 'Request Tracking', 'sr', '', '~/Projects/request-tracking', NULL, 1, 100, '2026-11-01T00:00:00.000Z')`).run();
  const ids: number[] = [];
  for (let i = 0; i < 2; i += 1) {
    const created = await createRequest(ctxOf(env, PARTNER), { ...FEATURE, title: `${FEATURE.title} ${i}` });
    await act(ctxOf(env, OWNER), created.id, 'approve');
    ids.push(created.id);
  }
  const max = await env.DB.prepare('SELECT MAX(id) AS id FROM events').first<{ id: number }>();
  await setSetting(env, CURSOR_KEY, String(max?.id ?? 0), AT);
  if (batch) await setSetting(env, BATCH_SETTING, batch, AT);
  for (const id of ids) {
    await env.DB.prepare('INSERT INTO events (request_id, actor, actor_kind, kind, detail, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .bind(id, ACCEPTOR.name, 'owner', 'action:reopen', '', AT).run();
  }
  return { env, ids };
}

const count = async (env: ReturnType<typeof testEnv>, sql: string): Promise<number> =>
  (await env.DB.prepare(sql).first<{ n: number }>())?.n ?? 0;

describe('prompt caching (RT-1689)', () => {
  it('marks a stable system prompt for the 5-minute cache and leaves an empty one plain', () => {
    expect(cachedSystem('Rules')).toEqual([{ type: 'text', text: 'Rules', cache_control: { type: 'ephemeral' } }]);
    expect(cachedSystem('  ')).toBe('  ');
    const params = askParams(MODEL, 'Rules', 'Prompt', z.object({ a: z.string() }), 100);
    expect(params.system).toEqual(cachedSystem('Rules'));
    expect(params.messages).toEqual([{ role: 'user', content: 'Prompt' }]);
  });
});

describe('batch path (RT-1689)', () => {
  it('reads the setting: off by default, all, or a list of kinds', () => {
    expect(batchKindsOf('')).toEqual(new Set());
    expect(batchKindsOf('off')).toEqual(new Set());
    expect(batchKindsOf('on')).toEqual(new Set(['lesson']));
    expect(batchKindsOf('ALL')).toEqual(new Set(['lesson']));
    expect(batchKindsOf('report, lesson')).toEqual(new Set(['lesson']));
    expect(batchKindsOf('report')).toEqual(new Set());
  });

  it('prices a batch answer at half the cached price and keeps the list price', () => {
    const sync = usageOf(MODEL, RAW);
    const batch = batchUsageOf(MODEL, RAW, 2);
    expect(BATCH_RATE).toBe(0.5);
    expect(batch.costUsd).toBeCloseTo(sync.costUsd / 2, 12);
    expect(batch.listCostUsd).toBe(sync.listCostUsd);
    expect(batch.keySlot).toBe(2);
  });

  it('keeps the synchronous path while the setting is off', async () => {
    const { env } = await setup('');
    const batches = new FakeBatches();
    const client = fakeClient([lesson('missing-screenshots'), lesson('missing-screenshots')]);
    const report = await runLessons(env, NOW, client, batches);
    expect(report).toMatchObject({ events: 2, lessons: 2, calls: 2, batched: 0 });
    expect(client.calls).toBe(2);
    expect(batches.created).toEqual([]);
  });

  it('sends the calls as one batch and stores the lessons at the batch price when it ends', async () => {
    const { env, ids } = await setup();
    const batches = new FakeBatches();
    const client = fakeClient([]);
    const report = await runLessons(env, NOW, client, batches);
    expect(report).toMatchObject({ events: 2, lessons: 0, calls: 2, batched: 2 });
    expect(client.calls).toBe(0);
    expect(batches.created).toHaveLength(1);
    const items = batches.created[0]!;
    expect(items.map((i) => i.params.model)).toEqual([MODEL, MODEL]);
    expect(items[0]!.params.system).toEqual(expect.arrayContaining([expect.objectContaining({ cache_control: { type: 'ephemeral' } })]));
    // The cursor moved past the batched events: the next run does not send them again.
    expect(Number(await getSetting(env, CURSOR_KEY))).toBeGreaterThan(0);
    expect(await runLessons(env, NOW + 300_000, client, batches)).toMatchObject({ events: 0, batched: 0 });

    // Still running: nothing is stored.
    const handlers = { lesson: finishBatchedLesson };
    expect(await pollBatches(env, NOW + 60_000, () => batches, handlers)).toMatchObject({ open: 1, ended: 0 });
    expect(await count(env, 'SELECT COUNT(*) AS n FROM lessons')).toBe(0);

    batches.state = 'ended';
    batches.outcomes = items.map((i) => succeeded(i.customId, lesson('missing-screenshots')));
    expect(await pollBatches(env, NOW + 120_000, () => batches, handlers)).toMatchObject({ open: 0, ended: 1, items: 2, failed: 0 });
    const lessons = (await env.DB.prepare('SELECT request_id, pattern, cost_usd FROM lessons ORDER BY request_id').all<{ request_id: number; pattern: string; cost_usd: number }>()).results;
    const half = batchUsageOf(MODEL, RAW).costUsd;
    expect(lessons).toEqual(ids.map((id) => ({ request_id: id, pattern: 'missing-screenshots', cost_usd: half })));
    const usage = (await env.DB.prepare("SELECT cost_usd, key_slot FROM ai_usage WHERE kind = 'lesson'").all<{ cost_usd: number; key_slot: number }>()).results;
    expect(usage).toEqual([{ cost_usd: half, key_slot: 2 }, { cost_usd: half, key_slot: 2 }]);
    const row = await env.DB.prepare('SELECT state, cost_usd, error FROM ai_batches').first<{ state: string; cost_usd: number; error: string }>();
    expect(row?.state).toBe('ended');
    expect(row?.cost_usd).toBeCloseTo(half * 2, 12);
    expect(row?.error).toBe('');

    // An ended batch is handled once.
    expect(await pollBatches(env, NOW + 180_000, () => batches, handlers)).toMatchObject({ open: 0, ended: 0 });
    expect(await count(env, "SELECT COUNT(*) AS n FROM ai_usage WHERE kind = 'lesson'")).toBe(2);
  });

  it('calls one by one when the batch API refuses, so no event is lost', async () => {
    const { env } = await setup();
    const batches = new FakeBatches();
    batches.refuse = true;
    const client = fakeClient([lesson('missing-screenshots'), lesson('missing-screenshots')]);
    const report = await runLessons(env, NOW, client, batches);
    expect(report).toMatchObject({ events: 2, lessons: 2, calls: 2, batched: 0 });
    expect(client.calls).toBe(2);
    expect(await count(env, 'SELECT COUNT(*) AS n FROM ai_batches')).toBe(0);
  });

  it('stores a failed item as unclassified and closes a batch whose key is gone', async () => {
    const { env } = await setup();
    const batches = new FakeBatches();
    await runLessons(env, NOW, fakeClient([]), batches);
    const items = batches.created[0]!;
    batches.state = 'ended';
    batches.outcomes = [{ customId: items[0]!.customId, type: 'expired' }, succeeded(items[1]!.customId, lesson('missing-screenshots'))];
    await pollBatches(env, NOW + 60_000, () => batches, { lesson: finishBatchedLesson });
    const patterns = (await env.DB.prepare('SELECT pattern, cause FROM lessons ORDER BY id').all<{ pattern: string; cause: string }>()).results;
    expect(patterns.map((p) => p.pattern).sort()).toEqual(['missing-screenshots', 'unclassified']);
    expect(patterns.find((p) => p.pattern === 'unclassified')?.cause).toContain('expired');
    expect(await count(env, "SELECT COUNT(*) AS n FROM ai_usage WHERE kind = 'lesson'")).toBe(1);

    // A second run whose key was removed: closed as failed, its items still become lessons.
    const second = await setup();
    const other = new FakeBatches();
    await runLessons(second.env, NOW, fakeClient([]), other);
    const report = await pollBatches(second.env, NOW + 60_000, () => null, { lesson: finishBatchedLesson });
    expect(report).toMatchObject({ ended: 1, items: 2, failed: 1 });
    const row = await second.env.DB.prepare('SELECT state, error FROM ai_batches').first<{ state: string; error: string }>();
    expect(row?.state).toBe('failed');
    expect(row?.error).toContain('key 2 is not set');
    expect(await count(second.env, "SELECT COUNT(*) AS n FROM lessons WHERE pattern = 'unclassified'")).toBe(2);
  });

  it('keeps a batch open when polling fails, and logs it', async () => {
    const { env } = await setup();
    const batches = new FakeBatches();
    await runLessons(env, NOW, fakeClient([]), batches);
    batches.retrieve = async () => { throw new Error('api unreachable'); };
    expect(await pollBatches(env, NOW + 60_000, () => batches, { lesson: finishBatchedLesson })).toMatchObject({ ended: 0, failed: 1 });
    expect(await count(env, "SELECT COUNT(*) AS n FROM ai_batches WHERE state = 'in_progress'")).toBe(1);
  });
});
