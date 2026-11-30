import { describe, expect, it, vi } from 'vitest';
import { mcpAccessGate } from '../src/mcpAccess';
import { testEnv } from './d1';

const b64 = (data: string | ArrayBuffer) => Buffer.from(typeof data === 'string' ? data : new Uint8Array(data)).toString('base64url');
const pair = await crypto.subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify']);
const jwk = { ...(await crypto.subtle.exportKey('jwk', pair.publicKey)), kid: 'k1', alg: 'RS256' };

async function jwt(payload: Record<string, unknown>): Promise<string> {
  const head = b64(JSON.stringify({ alg: 'RS256', kid: 'k1' }));
  const body = b64(JSON.stringify(payload));
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', pair.privateKey, new TextEncoder().encode(`${head}.${body}`));
  return `${head}.${body}.${b64(sig)}`;
}
const good = { aud: ['mcp-aud'], iss: 'https://team.example', exp: Math.floor(Date.now() / 1000) + 600, common_name: 'abc.access' };
const call = (token?: string) => new Request('https://rt.test/mcp', { headers: token ? { 'Cf-Access-Jwt-Assertion': token } : {} });
vi.stubGlobal('fetch', async () => Response.json({ keys: [jwk] }));

describe('mcpAccessGate (RT-0781)', () => {
  const env = (extra = {}) => testEnv({ MCP_ACCESS_AUD: 'mcp-aud', ...extra });

  it('leaves a door alone when it is not listed', async () => {
    expect(await mcpAccessGate(env(), call(), 'mcp')).toBeNull();
  });
  it('refuses an enforced door without, or with a wrong, token', async () => {
    const e = env({ MCP_ACCESS_ENFORCE: 'mcp,cloud' });
    expect((await mcpAccessGate(e, call(), 'mcp'))?.status).toBe(403);
    expect((await mcpAccessGate(e, call(await jwt({ ...good, aud: ['other'] })), 'cloud'))?.status).toBe(403);
    expect((await mcpAccessGate(e, call(await jwt({ ...good, exp: 1 })), 'cloud'))?.status).toBe(403);
    expect((await mcpAccessGate(e, call(await jwt({ ...good, iss: 'https://evil.example' })), 'cloud'))?.status).toBe(403);
    expect((await mcpAccessGate(e, call(await jwt({ ...good, common_name: undefined, email: 'a@b.c' })), 'cloud'))?.status).toBe(403);
    expect((await mcpAccessGate(e, call(`${(await jwt(good)).slice(0, -4)}AAAA`), 'cloud'))?.status).toBe(403);
  });
  it('lets an enforced door through with a valid service token, and only that door is gated', async () => {
    const e = env({ MCP_ACCESS_ENFORCE: 'mcp' });
    expect(await mcpAccessGate(e, call(await jwt(good)), 'mcp')).toBeNull();
    expect(await mcpAccessGate(e, call(), 'partner')).toBeNull();
  });
  it('fails closed when enforced but no audience is configured', async () => {
    const e = testEnv({ MCP_ACCESS_ENFORCE: 'inspect' });
    expect((await mcpAccessGate(e, call(await jwt(good)), 'inspect'))?.status).toBe(403);
  });
  it('log mode lets the call through and warns', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(await mcpAccessGate(env({ MCP_ACCESS_LOG: 'partner' }), call(), 'partner')).toBeNull();
    expect(warn).toHaveBeenCalledOnce();
    warn.mockRestore();
  });
});
