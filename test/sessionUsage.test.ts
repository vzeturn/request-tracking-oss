import { describe, expect, it } from 'vitest';
import worker from '../src/index';
import type { Env } from '../src/env';
import { testEnv } from './d1';
import { withAiUsage } from './migrate0066';

const exec = { waitUntil: (work: Promise<unknown>) => { void work.catch(() => undefined); }, passThroughOnException() {} };
const push = (env: Env, body: unknown, token = 'ingest-token') =>
  (worker as { fetch: (r: Request, e: unknown, c: unknown) => Promise<Response> }).fetch(new Request('https://rt.test/api/ingest/ai-usage', {
    method: 'POST', body: JSON.stringify(body), headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
  }), env, exec);

const usageEnv = (): Env => withAiUsage(testEnv());
const rows = (env: Env): unknown[] =>
  (env.DB as unknown as { raw: { prepare: (s: string) => { all: () => unknown[] } } }).raw
    .prepare('SELECT machine, session_id, day, slot, model, project_id, input_tokens, output_tokens, list_cost_usd FROM ai_session_usage ORDER BY session_id').all();

const record = { session_id: 's1', day: '2026-11-20', slot: 8, model: 'claude-opus-5-5', project_id: 'pad-order', input_tokens: 1_000_000, output_tokens: 100_000 };

describe('POST /api/ingest/ai-usage', () => {
  it('needs the ingest bearer', async () => {
    expect((await push(usageEnv(), { machine: 'imac', records: [] }, 'wrong')).status).toBe(401);
  });

  it('prices the tokens and replaces a session-day on a re-push', async () => {
    const env = usageEnv();
    const first = await push(env, { machine: 'imac', records: [record, { ...record, session_id: 's2', project_id: 'nope' }] });
    expect(first.status).toBe(200);
    expect(await first.json()).toEqual({ upserted: 2, list_cost_usd: 12 });
    await push(env, { machine: 'imac', records: [record] });
    expect(rows(env)).toEqual([
      { machine: 'imac', session_id: 's1', day: '2026-11-20', slot: 8, model: 'claude-opus-5-5', project_id: 'pad-order', input_tokens: 1_000_000, output_tokens: 100_000, list_cost_usd: 6 },
      { machine: 'imac', session_id: 's2', day: '2026-11-20', slot: 8, model: 'claude-opus-5-5', project_id: null, input_tokens: 1_000_000, output_tokens: 100_000, list_cost_usd: 6 },
    ]);
    // The same session pushed from another machine replaces the row instead of counting twice.
    await push(env, { machine: 'cloud', records: [{ ...record, input_tokens: 2_000_000 }] });
    expect(rows(env)[0]).toMatchObject({ machine: 'cloud', list_cost_usd: 10 });
    expect(rows(env)).toHaveLength(2);
  });

  it('refuses a malformed record', async () => {
    const env = usageEnv();
    expect((await push(env, { machine: 'imac', records: [{ ...record, day: '20/11/2026' }] })).status).toBe(400);
    expect((await push(env, { machine: '', records: [] })).status).toBe(400);
    expect((await push(env, { machine: 'imac', records: [{ ...record, output_tokens: -1 }] })).status).toBe(400);
    expect((await push(env, { machine: 'imac', records: [{ ...record, day: '2026-02-30' }] })).status).toBe(400);
    expect((await push(env, { machine: 'imac', records: [{ ...record, slot: 4 }] })).status).toBe(400);
    expect(rows(env)).toEqual([]);
  });
});
