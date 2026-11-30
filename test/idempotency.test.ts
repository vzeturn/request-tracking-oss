import { describe, expect, it, vi } from 'vitest';
import worker from '../src/index';
import { withIdempotency } from '../src/services/idempotency';
import { issueMonthInvoice } from '../src/services/invoices';
import { createRequest } from '../src/services/requests';
import { act } from '../src/services/workflow';
import { ingestStatement, logWork } from '../src/services/work';
import { AGENT, FEATURE, OWNER, ctxOf, testEnv } from './d1';

type Raw = { raw: { prepare: (sql: string) => { get: (...p: unknown[]) => unknown; all: (...p: unknown[]) => unknown[] } } };
const count = (env: ReturnType<typeof testEnv>, sql: string, ...params: unknown[]): number =>
  Number(((env.DB as unknown as Raw).raw.prepare(sql).get(...params) as { n: number }).n);

const exec = { waitUntil: (work: Promise<unknown>) => { void work.catch(() => undefined); }, passThroughOnException() {} };
const call = (env: unknown, path: string, init: RequestInit = {}) =>
  (worker as { fetch: (r: Request, e: unknown, c: unknown) => Promise<Response> }).fetch(new Request(`https://rt.test${path}`, init), env, exec);
const tool = async (env: unknown, name: string, args: unknown) => {
  const res = await call(env, '/mcp', {
    method: 'POST', headers: { Authorization: 'Bearer mcp-token', 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  });
  const reply = await res.json() as { result: { content: { text: string }[]; isError?: boolean } };
  return { isError: reply.result.isError, text: reply.result.content[0]!.text };
};

const statement = {
  month: '2026-11', closed: true, total_vnd: 1_500_000, usd_vnd: 26000,
  projects: [{ id: 'a', name: 'Dự án A', lines: [{ item: 'AI', amount_vnd: 1_000_000 }], total_vnd: 1_000_000 }],
  cloud: { lines: [{ item: 'Máy chủ', project: 'Dự án A', amount_vnd: 500_000, charged: true }] },
};

async function inProgress(env: ReturnType<typeof testEnv>): Promise<number> {
  const made = await createRequest(ctxOf(env, OWNER), FEATURE);
  if (made.status === 'submitted') await act(ctxOf(env, OWNER), made.id, 'approve');
  await act(ctxOf(env, AGENT), made.id, 'start');
  return made.id;
}

const WORK = { kind: 'labor', description: 'Rà soát và kiểm thử phiếu bếp', hours: 1 };
const DELIVERY = {
  solution: 'Thêm tùy chọn in một phiếu cho mỗi món.', result: 'Đã chạy trên hệ thống thật, bật trong Cài đặt máy in.',
};

describe('withIdempotency', () => {
  it('runs without a key every time, as before', async () => {
    const env = testEnv();
    let runs = 0;
    await withIdempotency(env, 's', undefined, {}, async () => ++runs);
    await withIdempotency(env, 's', undefined, {}, async () => ++runs);
    expect(runs).toBe(2);
  });
  it('rejects a malformed key', async () => {
    const env = testEnv();
    await expect(withIdempotency(env, 's', 'short', {}, async () => 1)).rejects.toMatchObject({ status: 400 });
    await expect(withIdempotency(env, 's', 'has space in it', {}, async () => 1)).rejects.toMatchObject({ status: 400 });
  });
  it('replays the stored result, refuses another payload and a key still in flight', async () => {
    const env = testEnv();
    let runs = 0;
    const first = await withIdempotency(env, 's', 'key-00000001', { a: 1, b: 2 }, async () => ({ n: ++runs }));
    const again = await withIdempotency(env, 's', 'key-00000001', { b: 2, a: 1 }, async () => ({ n: ++runs }));
    expect(again).toEqual(first);
    expect(runs).toBe(1);
    await expect(withIdempotency(env, 's', 'key-00000001', { a: 9 }, async () => 1)).rejects.toMatchObject({ status: 422 });
    // Another scope (another user) does not collide.
    expect(await withIdempotency(env, 't', 'key-00000001', { a: 9 }, async () => 'other')).toBe('other');

    let release: () => void = () => undefined;
    const slow = withIdempotency(env, 's', 'key-00000002', {}, () => new Promise<string>((resolve) => { release = () => resolve('done'); }));
    await new Promise((resolve) => setTimeout(resolve, 0));
    await expect(withIdempotency(env, 's', 'key-00000002', {}, async () => 'twice')).rejects.toMatchObject({ status: 409 });
    release();
    expect(await slow).toBe('done');
  });
  it('rethrows the work error when releasing the key also fails', async () => {
    const env = testEnv();
    const db = env.DB as unknown as { prepare: (sql: string) => unknown };
    const real = db.prepare.bind(db);
    db.prepare = (sql: string) => {
      if (/^DELETE FROM idempotency_keys WHERE scope/.test(sql)) throw new Error('db down');
      return real(sql);
    };
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await expect(withIdempotency(env, 's', 'key-00000004', {}, async () => { throw new Error('work failed'); })).rejects.toThrow('work failed');
    expect(String(logged.mock.calls[0]?.[0])).toContain('idempotency_release_failed');
    logged.mockRestore();
  });
  it('releases the key when the work fails, so a retry runs', async () => {
    const env = testEnv();
    await expect(withIdempotency(env, 's', 'key-00000003', {}, async () => { throw new Error('boom'); })).rejects.toThrow('boom');
    expect(await withIdempotency(env, 's', 'key-00000003', {}, async () => 'ok')).toBe('ok');
  });
  it('prunes keys older than a day', async () => {
    const env = testEnv();
    (env.DB as unknown as { raw: { exec: (sql: string) => void } }).raw.exec(
      "INSERT INTO idempotency_keys (scope, key, request_hash, response, status, created_at) VALUES ('s', 'old-key-0001', 'h', '1', 'done', '2020-01-01T00:00:00.000Z')",
    );
    expect(await withIdempotency(env, 's', 'old-key-0001', { x: 1 }, async () => 'fresh')).toBe('fresh');
  });
});

describe('idempotent writes', () => {
  it('logs work once for a repeated key', async () => {
    const env = testEnv();
    const id = await inProgress(env);
    const ctx = ctxOf(env, AGENT);
    const first = await logWork(ctx, { ...WORK, request_id: id }, 'work-key-0001');
    const second = await logWork(ctx, { ...WORK, request_id: id }, 'work-key-0001');
    expect(second).toEqual(first);
    expect(count(env, 'SELECT COUNT(*) AS n FROM work_logs WHERE request_id = ?', id)).toBe(1);
    await logWork(ctx, { ...WORK, request_id: id });
    expect(count(env, 'SELECT COUNT(*) AS n FROM work_logs WHERE request_id = ?', id)).toBe(2);
  });
  it('issues an invoice once for a repeated key, even with replace', async () => {
    const env = testEnv();
    await ingestStatement(env, statement);
    const ctx = ctxOf(env, OWNER);
    const first = await issueMonthInvoice(env, ctx, '2026-11', 'Owner', true, 'invoice-key-01');
    const second = await issueMonthInvoice(env, ctx, '2026-11', 'Owner', true, 'invoice-key-01');
    expect(second).toEqual(first);
    expect(count(env, 'SELECT COUNT(*) AS n FROM invoices')).toBe(1);
  });
  it('delivers once for a repeated key and replays the result', async () => {
    const env = testEnv();
    const id = await inProgress(env);
    const ctx = ctxOf(env, AGENT);
    const first = await act(ctx, id, 'deliver', DELIVERY, 'deliver-key-01');
    const second = await act(ctx, id, 'deliver', DELIVERY, 'deliver-key-01');
    expect(second).toEqual(first);
    expect(count(env, "SELECT COUNT(*) AS n FROM events WHERE request_id = ? AND kind = 'action:deliver'", id)).toBe(1);
    await expect(act(ctx, id, 'deliver', { ...DELIVERY, result: 'Một kết quả khác hẳn lần trước.' }, 'deliver-key-01'))
      .rejects.toMatchObject({ status: 422 });
  });
});

describe('idempotency over the wire', () => {
  it('honours the Idempotency-Key header on the work-log route', async () => {
    const env = testEnv({ ENVIRONMENT: 'dev', DEV_USER_EMAIL: 'owner@example.com' } as never);
    const id = await inProgress(env);
    const post = (key: string) => call(env, `/api/requests/${id}/work-logs`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'Idempotency-Key': key }, body: JSON.stringify(WORK),
    });
    const first = await post('web-key-00001');
    const second = await post('web-key-00001');
    expect(first.status).toBe(201);
    expect(second.status).toBe(201);
    expect(await second.json()).toEqual(await first.json());
    expect(count(env, 'SELECT COUNT(*) AS n FROM work_logs WHERE request_id = ?', id)).toBe(1);
    expect((await post('bad key')).status).toBe(400);
  });
  it('honours idempotency_key on the MCP log_work and deliver tools', async () => {
    const env = testEnv();
    const id = await inProgress(env);
    const work = { id: String(id), ...WORK, idempotency_key: 'mcp-key-00001' };
    const a = await tool(env, 'log_work', work);
    const b = await tool(env, 'log_work', work);
    expect(a.isError).toBeUndefined();
    expect(b.text).toBe(a.text);
    expect(count(env, 'SELECT COUNT(*) AS n FROM work_logs WHERE request_id = ?', id)).toBe(1);
    const delivery = { id: String(id), ...DELIVERY, idempotency_key: 'mcp-key-00002' };
    const d1 = await tool(env, 'deliver', delivery);
    const d2 = await tool(env, 'deliver', delivery);
    expect(d1.isError).toBeUndefined();
    expect(d2.isError).toBeUndefined();
    expect(count(env, "SELECT COUNT(*) AS n FROM events WHERE request_id = ? AND kind = 'action:deliver'", id)).toBe(1);
    const bad = await tool(env, 'log_work', { id: String(id), ...WORK, idempotency_key: 12345678 });
    expect(bad.isError).toBe(true);
    expect(bad.text).toContain('INVALID');
  });
});
