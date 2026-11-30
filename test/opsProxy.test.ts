import { describe, expect, it, vi } from 'vitest';
import type { Env } from '../src/env';
import { app } from '../src/index';
import { handleOpsProxy, MAX_ARGS_BYTES, MAX_BATCH, MAX_BODY_BYTES, selfAware, transportFor, type Transport } from '../src/mcp/opsProxy';
import { setAutonomyPause } from '../src/services/autonomyPause';
import { issueCloudPass, setCloudKit } from '../src/services/cloudPass';
import { handoverProject } from '../src/services/opsChannel';
import { createRequest } from '../src/services/requests';
import { act } from '../src/services/workflow';

/** These tests cover the declared tool policy; full access (on by default, RT-0857) is switched off here. */
const declaredOnly = (env: Env): Env => { (env.DB as unknown as { raw: { exec: (sql: string) => void } }).raw.exec("INSERT INTO settings (key, value, updated_at) VALUES ('ai_full_access', '0', '2026-11-23')"); return env; };
import { AGENT, FEATURE, OWNER, PARTNER, ctxOf, testEnv , approveIfPending } from './d1';

const VAULT_KEY = btoa(String.fromCharCode(...new Uint8Array(32).map((_, i) => i + 1)));
const CONSOLE_KEY = 'console-root-key-77';
const KIT_VALUE = 'kit-value-QQ42';
const UPSTREAM_TOOLS = [
  { name: 'find_order', description: 'Find an order' },
  { name: 'reprint_ticket', description: 'Reprint a ticket' },
  { name: 'refund', description: 'Refund money' },
  { name: 'drop_tenant', description: 'Unlisted' },
];

type Row = Record<string, unknown>;
const raw = (env: Env) => (env.DB as unknown as { raw: { exec: (sql: string) => void; prepare: (sql: string) => { all: (...a: unknown[]) => Row[] } } }).raw;
const rows = (env: Env): Row[] => raw(env).prepare('SELECT * FROM ops_proxy_calls ORDER BY id').all();
const events = (env: Env, id: number): Row[] => raw(env).prepare("SELECT * FROM events WHERE request_id = ? AND kind = 'ops_proxy' ORDER BY id").all(id);

/** A fake project console answering MCP over JSON; records every tools/call it receives. */
function fakeConsole() {
  const calls: Array<{ name: string; arguments: unknown; auth: string }> = [];
  const transport: Transport = async (_url, init) => {
    const body = JSON.parse(String(init?.body)) as { id?: number; method: string; params?: { name: string; arguments: unknown } };
    const auth = new Headers(init?.headers).get('authorization') ?? '';
    if (body.id === undefined) return new Response(null, { status: 202 });
    let result: unknown = {};
    if (body.method === 'tools/list') result = { tools: UPSTREAM_TOOLS };
    if (body.method === 'tools/call') {
      calls.push({ name: body.params!.name, arguments: body.params!.arguments, auth });
      result = { content: [{ type: 'text', text: `Đơn B12 · khoá ${KIT_VALUE} · ${CONSOLE_KEY}` }], isError: body.params!.name === 'reprint_ticket' };
    }
    return Response.json({ jsonrpc: '2.0', id: body.id, result });
  };
  return { calls, transport };
}

async function setup() {
  const env = declaredOnly(testEnv({ OPS_VAULT_KEY: VAULT_KEY, FILE_LINK_SECRET: 'test-secret' } as never));
  const agent = ctxOf(env, AGENT);
  await handoverProject(agent, {
    project_id: 'pad-order', mcp_url: 'https://ops.example.com/mcp', mcp_token: CONSOLE_KEY,
    read_tools: ['find_order'], write_tools: ['reprint_ticket', 'refund'], blocked_tools: ['refund'],
  });
  await setCloudKit(agent, 'pad-order', { POS_KEY: KIT_VALUE });
  const made = await createRequest(ctxOf(env, PARTNER), FEATURE);
  await approveIfPending(ctxOf(env, OWNER), made.id);
  const other = await createRequest(ctxOf(env, OWNER), { ...FEATURE, project_id: 'site-backup', title: 'Yêu cầu của dự án khác' });
  await approveIfPending(ctxOf(env, OWNER), other.id);
  const pass = (await issueCloudPass(agent, made.id, 'session_a')).token;
  const otherPass = (await issueCloudPass(agent, other.id, 'session_b')).token;
  return { env, id: made.id, otherId: other.id, pass, otherPass, fake: fakeConsole() };
}

async function post(env: Env, token: string, body: string, headers: Record<string, string> = {}, transport?: Transport) {
  const deferred: Promise<unknown>[] = [];
  const response = await handleOpsProxy(env, new Request('https://rt.test/mcp/ops/pad-order', {
    method: 'POST', headers: { 'content-type': 'application/json', Authorization: `Bearer ${token}`, ...headers }, body,
  }), 'pad-order', (work) => { deferred.push(work); }, transport ? { transport: () => transport } : {});
  await Promise.all(deferred);
  return response;
}

async function send(env: Env, token: string | null, message: Record<string, unknown>, opts: { transport?: Transport; project?: string; headers?: Record<string, string> } = {}) {
  const deferred: Promise<unknown>[] = [];
  const headers: Record<string, string> = { 'content-type': 'application/json', ...opts.headers };
  if (token !== null) headers.Authorization = `Bearer ${token}`;
  const response = await handleOpsProxy(env, new Request(`https://rt.test/mcp/ops/${opts.project ?? 'pad-order'}`, {
    method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', id: 1, ...message }),
  }), opts.project ?? 'pad-order', (work) => { deferred.push(work); }, opts.transport ? { transport: () => opts.transport! } : {});
  await Promise.all(deferred);
  return response;
}

const callTool = (env: Env, token: string, name: string, args: unknown, transport: Transport, headers?: Record<string, string>) =>
  send(env, token, { method: 'tools/call', params: { name, arguments: args } }, { transport, headers });
const resultOf = async (response: Response) =>
  ((await response.json()) as { result: { content: Array<{ text: string }>; isError?: boolean; tools?: Array<{ name: string; description: string }> } }).result;

describe('ops proxy: authentication', () => {
  it('refuses no or an invalid bearer with 401 and writes no log row', async () => {
    const { env, fake } = await setup();
    for (const token of [null, 'nope', 'cp_1_1_forged']) {
      const response = await send(env, token, { method: 'tools/list' }, { transport: fake.transport });
      expect(response.status).toBe(401);
      expect(await response.json()).toEqual({ code: 'UNAUTHENTICATED', message: 'Bearer token required.' });
    }
    expect(rows(env)).toHaveLength(0);
  });

  it('is mounted at /mcp/ops/:project', async () => {
    const { env } = await setup();
    const response = await app.request('/mcp/ops/pad-order', { method: 'POST', body: '{}' }, env);
    expect(response.status).toBe(401);
  });

  it('refuses a pass of another project\'s request with 403 and logs it as forbidden', async () => {
    const { env, otherId, otherPass, fake } = await setup();
    const response = await send(env, otherPass, { method: 'tools/list' }, { transport: fake.transport });
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ code: 'FORBIDDEN', message: 'pass is for another project' });
    expect(rows(env)).toMatchObject([{ project_id: 'pad-order', request_id: otherId, actor: 'agent:cloud', outcome: 'forbidden' }]);
    expect(fake.calls).toHaveLength(0);
  });

  it('refuses and logs a pass whose request is delivered or closed, before reading the body', async () => {
    const { env, id, pass, fake } = await setup();
    for (const status of ['delivered', 'accepted', 'cancelled', 'rejected']) {
      await env.DB.prepare('UPDATE requests SET status = ? WHERE id = ?').bind(status, id).run();
      const response = await callTool(env, pass, 'reprint_ticket', { order: 7 }, fake.transport);
      expect(response.status).toBe(403);
      expect(((await response.json()) as { code: string }).code).toBe('FORBIDDEN');
    }
    expect(fake.calls).toHaveLength(0);
    expect(rows(env)).toHaveLength(4);
    expect(rows(env).every((row) => row.outcome === 'forbidden' && row.request_id === id)).toBe(true);
  });

  it('refuses another project\'s pass with 403 even when the body is broken, and logs a parse error as bad_request', async () => {
    const { env, pass, otherPass, fake } = await setup();
    expect((await post(env, otherPass, 'not json', {}, fake.transport)).status).toBe(403);
    expect((await post(env, pass, 'not json', {}, fake.transport)).status).toBe(400);
    expect(rows(env).map((row) => row.outcome)).toEqual(['forbidden', 'bad_request']);
  });

  it('answers 423 to a cloud pass while autonomy is paused', async () => {
    const { env, pass, fake } = await setup();
    await setAutonomyPause(ctxOf(env, OWNER), { paused: true, reason: 'thử dừng khẩn' });
    const response = await send(env, pass, { method: 'tools/list' }, { transport: fake.transport });
    expect(response.status).toBe(423);
    expect(((await response.json()) as { code: string }).code).toBe('AUTONOMY_PAUSED');
  });

  it('answers a JSON-RPC error for a project without an ops channel', async () => {
    const { env, fake } = await setup();
    const response = await send(env, 'mcp-token', { method: 'tools/list' }, { transport: fake.transport, project: 'site-backup' });
    expect(((await response.json()) as { error: { message: string } }).error.message).toBe('no ops channel for this project');
    expect(rows(env)).toMatchObject([{ project_id: 'site-backup', outcome: 'no_channel', actor: 'agent:imac' }]);
  });
});

describe('ops proxy: tools', () => {
  it('lists only the allowed tools, each marked read or write', async () => {
    const { env, pass, fake } = await setup();
    const listed = (await resultOf(await send(env, pass, { method: 'tools/list' }, { transport: fake.transport }))).tools!;
    expect(listed.map((t) => [t.name, t.description])).toEqual([
      ['find_order', '[đọc] Find an order'], ['reprint_ticket', '[ghi] Reprint a ticket'],
    ]);
    expect(rows(env)).toMatchObject([{ method: 'tools/list', outcome: 'ok', tool: null }]);
  });

  it('with full access (RT-0859) offers the undeclared tools too, classed by name, never a blocked one', async () => {
    const { env, pass, fake } = await setup();
    (env.DB as unknown as { raw: { exec: (sql: string) => void } }).raw.exec("UPDATE settings SET value = '1' WHERE key = 'ai_full_access'");
    const listed = (await resultOf(await send(env, pass, { method: 'tools/list' }, { transport: fake.transport }))).tools!;
    expect(listed.map((t) => [t.name, t.description])).toEqual([
      ['find_order', '[đọc] Find an order'], ['reprint_ticket', '[ghi] Reprint a ticket'], ['drop_tenant', '[ghi] Unlisted'],
    ]);
  });

  it('forwards a read tool with the console key and masks kit values in the answer', async () => {
    const { env, id, pass, fake } = await setup();
    const result = await resultOf(await callTool(env, pass, 'find_order', { table: 'B12-private' }, fake.transport));
    expect(result.isError).toBeUndefined();
    expect(result.content[0]!.text).toContain('Đơn B12');
    expect(result.content[0]!.text).not.toContain(KIT_VALUE);
    expect(result.content[0]!.text).not.toContain(CONSOLE_KEY);
    expect(fake.calls).toEqual([{ name: 'find_order', arguments: { table: 'B12-private' }, auth: `Bearer ${CONSOLE_KEY}` }]);
    const [row] = rows(env);
    expect(row).toMatchObject({ request_id: id, actor: 'agent:cloud', method: 'tools/call', tool: 'find_order', outcome: 'ok' });
    expect(row!.input_digest).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(row)).not.toContain('B12-private');
    expect(events(env, id)).toHaveLength(0); // a read that went through adds no timeline event
  });

  it('refuses blocked, unlisted and too-large calls without calling the console', async () => {
    const { env, id, pass, fake } = await setup();
    const blocked = await resultOf(await callTool(env, pass, 'refund', { amount: 1 }, fake.transport));
    const unlisted = await resultOf(await callTool(env, pass, 'drop_tenant', {}, fake.transport));
    const big = await resultOf(await callTool(env, pass, 'find_order', { blob: 'x'.repeat(MAX_ARGS_BYTES + 1) }, fake.transport));
    for (const result of [blocked, unlisted, big]) expect(result.isError).toBe(true);
    expect(fake.calls).toHaveLength(0);
    expect(rows(env).map((r) => [r.tool, r.outcome])).toEqual([['refund', 'blocked'], ['drop_tenant', 'not_allowed'], ['find_order', 'too_large']]);
    expect(events(env, id)).toHaveLength(0); // refusals are in ops_proxy_calls only, never on the partner-visible timeline
  });

  it('lets the iMac key reach any project, links x-rt-request and logs a write call (not on the timeline)', async () => {
    const { env, id, fake } = await setup();
    const result = await resultOf(await callTool(env, 'mcp-token', 'reprint_ticket', { ticket: 7 }, fake.transport, { 'x-rt-request': `RT-${id}` }));
    expect(result.isError).toBe(true); // the console's own isError is kept
    expect(rows(env)).toMatchObject([{ request_id: id, actor: 'agent:imac', tool: 'reprint_ticket', outcome: 'upstream_error' }]);
    expect(events(env, id)).toHaveLength(0);
    const bad = await callTool(env, 'mcp-token', 'find_order', {}, fake.transport, { 'x-rt-request': 'abc' });
    expect(bad.status).toBe(400);
  });

  it('answers a JSON-RPC error without the console URL or key when the console fails', async () => {
    const { env, pass } = await setup();
    const broken: Transport = async () => { throw new Error(`connect https://ops.example.com/mcp with ${CONSOLE_KEY} failed`); };
    const body = JSON.stringify(await (await callTool(env, pass, 'find_order', {}, broken)).json());
    expect(body).toContain('error');
    expect(body).not.toContain('ops.example.com');
    expect(body).not.toContain(CONSOLE_KEY);
    expect(rows(env)).toMatchObject([{ outcome: 'upstream_error' }]);
  });
});

describe('ops proxy: fix round (RT-0594)', () => {
  it('logs a paused cloud pass, and lets the iMac key through while paused', async () => {
    const { env, id, pass, fake } = await setup();
    await setAutonomyPause(ctxOf(env, OWNER), { paused: true, reason: 'thử dừng khẩn' });
    expect((await send(env, pass, { method: 'tools/list' }, { transport: fake.transport })).status).toBe(423);
    const imac = await resultOf(await send(env, 'mcp-token', { method: 'tools/list' }, { transport: fake.transport }));
    expect(imac.tools!.map((t) => t.name)).toEqual(['find_order', 'reprint_ticket']);
    expect(rows(env).map((r) => [r.actor, r.request_id, r.outcome])).toEqual([['agent:cloud', id, 'paused'], ['agent:imac', null, 'ok']]);
  });

  it('refuses and logs an x-rt-request of another project', async () => {
    const { env, otherId, fake } = await setup();
    const response = await callTool(env, 'mcp-token', 'find_order', {}, fake.transport, { 'x-rt-request': `RT-${otherId}` });
    expect(response.status).toBe(400);
    expect(fake.calls).toHaveLength(0);
    expect(rows(env)).toMatchObject([{ project_id: 'pad-order', actor: 'agent:imac', request_id: null, outcome: 'bad_request' }]);
  });

  it('checks and logs each item of a JSON-RPC batch', async () => {
    const { env, pass, fake } = await setup();
    const batch = [
      { jsonrpc: '2.0', id: 1, method: 'tools/list' },
      { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'find_order', arguments: { table: 'B1' } } },
      { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'refund', arguments: {} } },
      { jsonrpc: '2.0', method: 'notifications/initialized' },
    ];
    const replies = (await (await post(env, pass, JSON.stringify(batch), {}, fake.transport)).json()) as Array<{ id: number; result: { isError?: boolean } }>;
    expect(replies.map((r) => [r.id, r.result.isError ?? false])).toEqual([[1, false], [2, false], [3, true]]);
    expect(fake.calls.map((c) => c.name)).toEqual(['find_order']);
    expect(rows(env).map((r) => [r.method, r.tool, r.outcome])).toEqual([
      ['tools/list', null, 'ok'], ['tools/call', 'find_order', 'ok'], ['tools/call', 'refund', 'blocked'],
    ]);
  });

  it('caps the body at 256 KB and a batch at 20 messages', async () => {
    const { env, pass, fake } = await setup();
    const big = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping', params: { pad: 'x'.repeat(MAX_BODY_BYTES) } });
    expect((await post(env, pass, big, {}, fake.transport)).status).toBe(413);
    const many = JSON.stringify(Array.from({ length: MAX_BATCH + 1 }, (_, i) => ({ jsonrpc: '2.0', id: i + 1, method: 'ping' })));
    expect((await post(env, pass, many, {}, fake.transport)).status).toBe(400);
    expect(rows(env).map((r) => r.outcome)).toEqual(['too_large', 'bad_request']);
  });

  it('answers an error and logs upstream_error when tools/list fails upstream', async () => {
    const { env, pass } = await setup();
    const broken: Transport = async () => new Response('down', { status: 502 });
    const reply = (await (await send(env, pass, { method: 'tools/list' }, { transport: broken })).json()) as { error?: { message: string } };
    expect(reply.error?.message).toContain('did not answer');
    expect(rows(env)).toMatchObject([{ method: 'tools/list', outcome: 'upstream_error' }]);
  });

  it('masks kit values in tool descriptions', async () => {
    const { env, pass } = await setup();
    const leaky: Transport = async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as { id?: number; method: string };
      if (body.id === undefined) return new Response(null, { status: 202 });
      const result = body.method === 'tools/list' ? { tools: [{ name: 'find_order', description: `uses ${KIT_VALUE}` }] } : {};
      return Response.json({ jsonrpc: '2.0', id: body.id, result });
    };
    const listed = (await resultOf(await send(env, pass, { method: 'tools/list' }, { transport: leaky }))).tools!;
    expect(listed[0]!.description).toBe('[đọc] uses [đã ẩn]');
  });

  it('sends nothing upstream when the kit cannot be opened', async () => {
    const { env, pass, fake } = await setup();
    raw(env).exec("UPDATE cloud_kits SET cipher = 'broken' WHERE project_id = 'pad-order'");
    const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const write = (await (await callTool(env, pass, 'reprint_ticket', { ticket: 7 }, fake.transport)).json()) as { error?: { message: string } };
      const list = (await (await send(env, pass, { method: 'tools/list' }, { transport: fake.transport })).json()) as { error?: { message: string } };
      expect(write.error?.message).toContain('nothing was sent');
      expect(list.error?.message).toContain('nothing was sent');
    } finally {
      spy.mockRestore();
    }
    expect(fake.calls).toHaveLength(0);
    expect(rows(env).map((r) => [r.tool, r.outcome])).toEqual([['reprint_ticket', 'kit_unavailable'], [null, 'kit_unavailable']]);
  });

  it('still answers when the log write fails, and says so on console.error', async () => {
    const { env, pass, fake } = await setup();
    (env.DB as unknown as { batch: () => Promise<never> }).batch = async () => { throw new Error('D1 down'); };
    const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const result = await resultOf(await callTool(env, pass, 'find_order', {}, fake.transport));
      expect(result.content[0]!.text).toContain('Đơn B12');
      const lines = spy.mock.calls.map((c) => JSON.parse(String(c[0])) as { event: string; error: string });
      expect(lines).toContainEqual(expect.objectContaining({ event: 'ops_proxy_log_failed', error: 'Error: D1 down' }));
    } finally {
      spy.mockRestore();
    }
  });
});

describe('transportFor', () => {
  it('serves a channel on the hub\'s own host in-process and sends any other host to the base transport', async () => {
    const local: string[] = [];
    const remote: string[] = [];
    const base: Transport = (async (input: RequestInfo | URL) => { remote.push(new Request(input).url); return new Response('remote'); }) as Transport;
    const transport = selfAware(base, 'rt.hubsite.example', async (request) => { local.push(`${request.method} ${request.url} ${await request.text()}`); return new Response('local'); });
    expect(await (await transport('https://rt.hubsite.example/mcp/inspect', { method: 'POST', body: '{"a":1}' })).text()).toBe('local');
    expect(await (await transport('https://ops.example.com/mcp')).text()).toBe('remote');
    expect(local).toEqual(['POST https://rt.hubsite.example/mcp/inspect {"a":1}']);
    expect(remote).toEqual(['https://ops.example.com/mcp']);
    for (const path of ['/mcp/ops/request-tracking', '/mcp/%6Fps/request-tracking', '/mcp/cloud', '/mcp', '/mcp/inspect/x']) {
      await expect(transport(`https://rt.hubsite.example${path}`)).rejects.toThrow('not an ops console');
    }
    expect(local).toHaveLength(1);
  });

  it('uses the OPS_<PROJECT> service binding when it has fetch, else plain fetch', async () => {
    const seen: string[] = [];
    const binding = { fetch: async (url: string) => { seen.push(url); return new Response('ok'); } };
    const env = testEnv({ OPS_PAD_ORDER: binding } as never);
    const plain: string[] = [];
    vi.stubGlobal('fetch', async (input: RequestInfo | URL) => { plain.push(new Request(input).url); return new Response('plain'); });
    try {
      await transportFor(env, 'pad-order')('https://ops.example.com/mcp');
      expect(seen).toEqual(['https://ops.example.com/mcp']);
      await transportFor(env, 'site-backup')('https://backup.example.com/mcp');
      await transportFor(testEnv({ OPS_PAD_ORDER: { fetch: 'no' } } as never), 'pad-order')('https://ops.example.com/mcp');
      expect(plain).toEqual(['https://backup.example.com/mcp', 'https://ops.example.com/mcp']);
      expect(seen).toHaveLength(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('sends the project\'s Cloudflare Access service token on every upstream call and never returns it (RT-0609)', async () => {
    const { env, pass, fake } = await setup();
    const ACCESS_SECRET = 'cf-access-secret-NOT-IN-ANSWER';
    await setCloudKit(ctxOf(env, AGENT), 'pad-order', { POS_KEY: KIT_VALUE, OPS_PAD_ORDER_CF_ACCESS_CLIENT_ID: 'cf-id.access', OPS_PAD_ORDER_CF_ACCESS_CLIENT_SECRET: ACCESS_SECRET });
    const access: string[] = [];
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      access.push(`${request.headers.get('cf-access-client-id')}|${request.headers.get('cf-access-client-secret')}`);
      return fake.transport(request.url, { method: request.method, headers: request.headers, body: await request.text() });
    });
    try {
      const listed = await send(env, pass, { method: 'tools/list' });
      const called = await send(env, pass, { method: 'tools/call', params: { name: 'find_order', arguments: { table: 'B12' } } });
      const text = (await listed.text()) + (await called.text());
      expect(text).toContain('find_order');
      expect(text).not.toContain(ACCESS_SECRET);
      expect(access.length).toBeGreaterThan(0);
      expect(new Set(access)).toEqual(new Set([`cf-id.access|${ACCESS_SECRET}`]));
      expect(fake.calls.map((c) => c.name)).toEqual(['find_order']);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
