import { describe, expect, it } from 'vitest';
import worker from '../src/index';
import { verifySignature } from '../src/discord/api';
import { FEATURE, testEnv } from './d1';

const exec = { waitUntil: (work: Promise<unknown>) => { void work.catch(() => undefined); }, passThroughOnException() {} };
const call = (env: unknown, path: string, init: RequestInit = {}) =>
  (worker as { fetch: (r: Request, e: unknown, c: unknown) => Promise<Response> }).fetch(new Request(`https://rt.test${path}`, init), env, exec);
const rpc = (env: unknown, method: string, params: unknown = {}, token = 'mcp-token') =>
  call(env, '/mcp', {
    method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
const hex = (bytes: ArrayBuffer) => [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, '0')).join('');

describe('mcp', () => {
  it('refuses a missing or wrong token', async () => {
    const env = testEnv();
    expect((await call(env, '/mcp', { method: 'POST', body: '{}' })).status).toBe(401);
    expect((await rpc(env, 'tools/list', {}, 'nope')).status).toBe(401);
  });
  it('initializes, lists tools and works a request end to end', async () => {
    const env = testEnv();
    const init = await (await rpc(env, 'initialize', { protocolVersion: '2025-06-18' })).json() as { result: { protocolVersion: string; instructions: string } };
    expect(init.result.protocolVersion).toBe('2025-06-18');
    const tools = await (await rpc(env, 'tools/list')).json() as { result: { tools: { name: string }[] } };
    const names = tools.result.tools.map((t) => t.name);
    expect(names).toEqual(expect.arrayContaining(['create_request', 'deliver', 'confirm_delivery', 'set_waiting', 'log_work', 'update_task', 'get_costs']));
    expect(names).not.toContain('approve');

    const tool = async (name: string, args: unknown) => {
      const reply = await (await rpc(env, 'tools/call', { name, arguments: args })).json() as { result: { content: { text: string }[]; isError?: boolean } };
      return { ...reply.result, text: reply.result.content[0]!.text };
    };
    expect((await tool('list_requests', {})).text).toBe('[]');
    const made = await tool('create_request', FEATURE);
    expect(made.isError).toBeUndefined();
    expect(JSON.parse(made.text)).toMatchObject({ code: 'RT-0001', status: 'approved' });
    expect(JSON.parse((await tool('start_work', { id: 'RT-0001', estimate_hours: 2 })).text)).toMatchObject({ status: 'in_progress', estimate_hours: 2 });
    expect((await tool('deliver', { id: 'RT-0001', solution: 'x', result: 'y' })).isError).toBe(true);
    expect((await tool('nope', {})).isError).toBe(true);
    expect((await call(env, '/mcp', { method: 'POST', headers: { Authorization: 'Bearer mcp-token' }, body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) })).status).toBe(202);
  });
});

describe('web api', () => {
  it('rejects requests without an Access token and serves an invited user in dev mode', async () => {
    expect((await call(testEnv(), '/api/me')).status).toBe(401);
    const env = testEnv({ ENVIRONMENT: 'dev', DEV_USER_EMAIL: 'owner@example.com' } as never);
    const me = await (await call(env, '/api/me')).json() as { user: { role: string } };
    expect(me.user.role).toBe('owner');
    const created = await call(env, '/api/requests', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(FEATURE) });
    expect(created.status).toBe(201);
    const bad = await call(env, '/api/requests', { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example' }, body: JSON.stringify(FEATURE) });
    expect(bad.status).toBe(403);
  });
  it('no longer accepts pushed cost statements', async () => {
    const env = testEnv();
    const res = await call(env, '/api/ingest/cost-statement', { method: 'POST', body: '{}', headers: { Authorization: 'Bearer ingest-token' } });
    expect(res.status).not.toBe(200);
  });
});

describe('discord', () => {
  it('verifies an Ed25519 signature and refuses a tampered body', async () => {
    const pair = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']) as CryptoKeyPair;
    const publicKey = hex(await crypto.subtle.exportKey('raw', pair.publicKey));
    const signature = hex(await crypto.subtle.sign('Ed25519', pair.privateKey, new TextEncoder().encode('1700000000{"type":1}')));
    expect(await verifySignature(publicKey, signature, '1700000000', '{"type":1}')).toBe(true);
    expect(await verifySignature(publicKey, signature, '1700000000', '{"type":2}')).toBe(false);
    expect(await verifySignature('zz', signature, '1700000000', '{"type":1}')).toBe(false);

    const env = testEnv({ DISCORD_PUBLIC_KEY: publicKey } as never);
    const ping = await call(env, '/discord/interactions', { method: 'POST', body: '{"type":1}', headers: { 'X-Signature-Ed25519': signature, 'X-Signature-Timestamp': '1700000000' } });
    expect(await ping.json()).toEqual({ type: 1 });
    const forged = await call(env, '/discord/interactions', { method: 'POST', body: '{"type":2}', headers: { 'X-Signature-Ed25519': signature, 'X-Signature-Timestamp': '1700000000' } });
    expect(forged.status).toBe(401);
  });
  it('answers anything but a decision card press with a short note that points to the web (ADR 0116)', async () => {
    const pair = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']) as CryptoKeyPair;
    const env = testEnv({ DISCORD_PUBLIC_KEY: hex(await crypto.subtle.exportKey('raw', pair.publicKey)), DISCORD_OWNER_IDS: '42' } as never);
    const press = async (body: string) => {
      const signature = hex(await crypto.subtle.sign('Ed25519', pair.privateKey, new TextEncoder().encode(`1700000000${body}`)));
      const res = await call(env, '/discord/interactions', { method: 'POST', body, headers: { 'X-Signature-Ed25519': signature, 'X-Signature-Timestamp': '1700000000' } });
      return res.json() as Promise<{ type: number; data: { content: string; flags: number } }>;
    };
    for (const body of [
      JSON.stringify({ type: 2, member: { user: { id: '42' } }, data: { name: 'rt' } }),
      JSON.stringify({ type: 3, member: { user: { id: '42' } }, data: { custom_id: 'rt:approve:7' } }),
    ]) {
      const answer = await press(body);
      expect(answer.type).toBe(4);
      expect(answer.data.flags).toBe(64);
      expect(answer.data.content).toContain('chỉ còn dùng cho thẻ quyết định');
    }
  });
});
