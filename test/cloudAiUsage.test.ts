import { describe, expect, it } from 'vitest';
import worker from '../src/index';
import type { Env } from '../src/env';
import { handleDispatch } from '../src/mcp/dispatch';
import { dispatchBatch, type BatchResult } from '../src/services/batches';
import { CLOUD_MACHINE, MAX_REQUEST_CODES } from '../src/services/cloudAiUsage';
import { createRequest } from '../src/services/requests';
import { act } from '../src/services/workflow';
import { FEATURE, OWNER, PARTNER, ctxOf, testEnv } from './d1';

/** RT-0605 (ADR 0095): a cloud lead session pushes its own AI with its dispatch token, tied to the requests it worked. */

const none = () => undefined;
const exec = { waitUntil: (work: Promise<unknown>) => { void work.catch(() => undefined); }, passThroughOnException() {} };
const push = (env: Env, body: unknown, token: string) =>
  (worker as { fetch: (r: Request, e: unknown, c: unknown) => Promise<Response> }).fetch(new Request('https://rt.test/api/ingest/cloud-ai-usage', {
    method: 'POST', body: JSON.stringify(body), headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
  }), env, exec);

type Raw = { raw: { prepare: (s: string) => { all: () => unknown[] } } };
const query = (env: Env, sql: string): unknown[] => (env.DB as unknown as Raw).raw.prepare(sql).all();

const record = { session_id: 'lead-1', day: '2026-11-21', slot: 8, model: 'claude-opus-5-5', input_tokens: 1_000_000, output_tokens: 100_000 };

const batchOf = (result: BatchResult) => {
  if (result.state !== 'batch') throw new Error(`expected a batch, got ${result.state}`);
  return result;
};

/** Two approved pad-order requests handed to account 1 in a batch, one handed to account 2, one never handed out. */
async function setup() {
  const env = testEnv({ FILE_LINK_SECRET: 'test-secret', CLOUD_DISPATCH_TOKEN: 'token-a1', CLOUD_DISPATCH_TOKEN_2: 'token-a2' } as never);
  await env.DB.prepare("UPDATE projects SET github = 'example-org/acme-pad-order' WHERE id = 'pad-order'").run();
  const made = async (title: string) => {
    const request = await createRequest(ctxOf(env, PARTNER), { ...FEATURE, title });
    await act(ctxOf(env, OWNER), request.id, 'approve');
    return request.id;
  };
  await made('Yêu cầu thứ nhất của đối tác');
  await made('Yêu cầu thứ hai của đối tác');
  const first = [
    ...batchOf(await dispatchBatch(env, none, Date.now(), undefined, 1, null, 'account-1')).items.map((i) => i.code),
    ...batchOf(await dispatchBatch(env, none, Date.now(), undefined, 1, null, 'account-1')).items.map((i) => i.code),
  ]; // one request per batch; this session asked twice
  await made('Yêu cầu thứ ba của đối tác');
  const second = batchOf(await dispatchBatch(env, none, Date.now(), undefined, 1, null, 'account-2')).items.map((i) => i.code);
  const loose = await made('Yêu cầu chưa giao cho ai');
  return { env, first, second, loose: `RT-${String(loose).padStart(4, '0')}` };
}

describe('POST /api/ingest/cloud-ai-usage', () => {
  it('records the account that took a batch', async () => {
    const { env } = await setup();
    expect(query(env, 'SELECT account FROM dispatch_batches ORDER BY id')).toEqual([{ account: 'account-1' }, { account: 'account-1' }, { account: 'account-2' }]);
  });

  it('/mcp/dispatch stores the account of the bearer on the batch it hands out', async () => {
    const env = testEnv({ FILE_LINK_SECRET: 'test-secret', CLOUD_DISPATCH_TOKEN: 'token-a1', CLOUD_DISPATCH_TOKEN_2: 'token-a2' } as never);
    await env.DB.prepare("UPDATE projects SET github = 'example-org/acme-pad-order' WHERE id = 'pad-order'").run();
    const request = await createRequest(ctxOf(env, PARTNER), { ...FEATURE, title: 'Yêu cầu giao qua cổng điều phối' });
    await act(ctxOf(env, OWNER), request.id, 'approve');
    const response = await handleDispatch(env, new Request('https://rt.test/mcp/dispatch', {
      method: 'POST', headers: { Authorization: 'Bearer token-a2', 'content-type': 'application/json' }, body: JSON.stringify({ mode: 'batch' }),
    }), none);
    expect(((await response.json()) as { state: string }).state).toBe('batch');
    expect(query(env, 'SELECT account FROM dispatch_batches')).toEqual([{ account: 'account-2' }]);
  });

  it('needs a dispatch token: the ingest token or anything else is refused', async () => {
    const { env } = await setup();
    expect((await push(env, { records: [record] }, 'ingest-token')).status).toBe(401);
    expect((await push(env, { records: [record] }, 'wrong')).status).toBe(401);
    expect((await push(env, { records: [record] }, '')).status).toBe(401);
    expect(query(env, 'SELECT * FROM ai_session_usage')).toEqual([]);
  });

  it('names the machine after the token account, whatever the body says', async () => {
    const { env } = await setup();
    const one = await push(env, { machine: 'imac', records: [record], requests: [] }, 'token-a1');
    expect(one.status).toBe(200);
    expect(await one.json()).toMatchObject({ upserted: 1, machine: 'cloud-a1', requests: [], ignored_requests: [] });
    await push(env, { machine: 'imac', records: [{ ...record, session_id: 'lead-2' }] }, 'token-a2');
    expect(query(env, 'SELECT session_id, machine FROM ai_session_usage ORDER BY session_id')).toEqual([
      { session_id: 'lead-1', machine: 'cloud-a1' }, { session_id: 'lead-2', machine: 'cloud-a2' },
    ]);
  });

  it('ties the sessions only to requests handed to its account, and takes their project', async () => {
    const { env, first, second, loose } = await setup();
    const answer = await push(env, {
      records: [record, { ...record, session_id: 'lead-sub', project_id: 'site-backup' }],
      requests: [...first, first[0], second[0], loose, 'not-a-code'],
    }, 'token-a1');
    expect(answer.status).toBe(200);
    expect(await answer.json()).toMatchObject({ upserted: 2, requests: first, ignored_requests: [second[0], loose, 'not-a-code'] });
    expect(query(env, 'SELECT session_id, project_id, list_cost_usd FROM ai_session_usage ORDER BY session_id')).toEqual([
      { session_id: 'lead-1', project_id: 'pad-order', list_cost_usd: 6 }, // no project of its own: the requests' project
      { session_id: 'lead-sub', project_id: 'site-backup', list_cost_usd: 6 },
    ]);
    const ids = first.map((code) => Number(code.slice(3)));
    expect(query(env, 'SELECT session_id, request_id, account FROM ai_session_requests ORDER BY session_id, request_id')).toEqual([
      { session_id: 'lead-1', request_id: ids[0], account: 'account-1' }, { session_id: 'lead-1', request_id: ids[1], account: 'account-1' },
      { session_id: 'lead-sub', request_id: ids[0], account: 'account-1' }, { session_id: 'lead-sub', request_id: ids[1], account: 'account-1' },
    ]);

    // A re-push replaces the usage row and keeps one attribution per session and request.
    await push(env, { records: [{ ...record, input_tokens: 2_000_000 }], requests: first }, 'token-a1');
    expect(query(env, "SELECT list_cost_usd FROM ai_session_usage WHERE session_id = 'lead-1'")).toEqual([{ list_cost_usd: 10 }]);
    expect(query(env, 'SELECT COUNT(*) AS n FROM ai_session_requests')).toEqual([{ n: 4 }]);
  });

  it('never takes over a row a machine pushed with the same key', async () => {
    const { env } = await setup();
    await env.DB.prepare(`INSERT INTO ai_session_usage (session_id, day, slot, model, machine, project_id, input_tokens, cache_read, cache_write_5m,
      cache_write_1h, output_tokens, attended_minutes, list_cost_usd, received_at) VALUES ('lead-1', '2026-11-21', 8, 'claude-opus-5-5', 'iMac', 'pad-order', 5, 0, 0, 0, 5, 0, 1, 'x')`).run();
    expect((await push(env, { records: [record], requests: [] }, 'token-a1')).status).toBe(200);
    expect(query(env, 'SELECT machine, input_tokens FROM ai_session_usage')).toEqual([{ machine: 'iMac', input_tokens: 5 }]);
  });

  it('refuses a malformed push and stores nothing', async () => {
    const { env } = await setup();
    const many = Array.from({ length: MAX_REQUEST_CODES + 1 }, (_, i) => `RT-${i + 1}`);
    expect((await push(env, { records: [record], requests: many }, 'token-a1')).status).toBe(400);
    expect((await push(env, { records: [record], requests: 'RT-0001' }, 'token-a1')).status).toBe(400);
    expect((await push(env, { requests: [] }, 'token-a1')).status).toBe(400);
    expect((await push(env, { records: [{ ...record, slot: 4 }] }, 'token-a1')).status).toBe(400);
    expect(query(env, 'SELECT * FROM ai_session_usage')).toEqual([]);
    expect(query(env, 'SELECT * FROM ai_session_requests')).toEqual([]);
  });

  it('names account 3 sessions cloud-a3 (RT-0659)', async () => {
    expect(CLOUD_MACHINE['account-3']).toBe('cloud-a3');
    const { env } = await setup();
    const three = { ...env, CLOUD_DISPATCH_TOKEN_3: 'token-a3' } as Env;
    const answer = await push(three, { records: [{ ...record, session_id: 'lead-3' }] }, 'token-a3');
    expect(answer.status).toBe(200);
    expect(await answer.json()).toMatchObject({ machine: 'cloud-a3' });
  });
});

