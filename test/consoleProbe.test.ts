import { describe, expect, it } from 'vitest';
import type { Env } from '../src/env';
import { callInspectTool } from '../src/mcp/inspect';
import { CONSOLE_CALLS_PER_HOUR, type ConsolePorts } from '../src/mcp/inspectConsoles';
import type { AccessReader } from '../src/services/accessPeople';
import { isProbePath, withoutQuery, type ConsoleCapture } from '../src/services/consoleProbe';
import { testEnv } from './d1';

/** RT-0297: console hosts, untrusted console screenshot and allow-listed machine-path probe of the inspection console. */

type Raw = { prepare: (sql: string) => { all: (...a: unknown[]) => unknown[]; run: (...a: unknown[]) => unknown } };
const raw = (env: Env): Raw => (env.DB as unknown as { raw: Raw }).raw;
type Block = { type: string; text?: string; data?: string };
const blocks = (result: unknown): Block[] => (result as { content: Block[] }).content;
const body = (result: unknown) => JSON.parse(blocks(result)[0]!.text!);
const isError = (result: unknown) => (result as { isError?: boolean }).isError === true;

const reader = (apps: unknown[]): AccessReader => ({
  users: async () => [], apps: async () => apps as never, detail: async () => ({ sessions: null, lastSeen: null, failed: null }),
});
const APPS = [
  { name: 'E-Invoice console', domain: 'app-einvoice.fly.dev', destinations: [{ type: 'public', uri: 'app-einvoice.fly.dev' }, { type: 'public', uri: 'einvoice.vendor.example/sso' }] },
  { name: 'Check-In console', domain: 'checkin.vendor.example' },
  { name: 'Wildcard', domain: '*.example.com' },
];
const accessEnv = () => testEnv({ CF_ACCOUNT_ID: 'acc', ACCESS_READ_TOKEN: 'read', ACCESS_CONSOLE_DOMAIN: 'vendor.example' } as Partial<Env>);
const run = (env: Env, name: string, args: Record<string, unknown>, ports: ConsolePorts) =>
  callInspectTool(env, name, args, undefined, undefined, undefined, undefined, ports);

describe('console tools (RT-0297)', () => {
  it('lists the console hosts from Access, host only, without wildcards, and logs the read', async () => {
    const env = accessEnv();
    const result = body(await run(env, 'console_hosts', {}, { reader: reader(APPS) }));
    expect(result.hosts).toEqual([
      { name: 'Check-In console', host: 'checkin.vendor.example' },
      { name: 'E-Invoice console', host: 'einvoice.vendor.example' },
    ]);
    expect(result.methods).toEqual(['GET', 'HEAD']);
    expect(raw(env).prepare("SELECT request_id, tool FROM inspect_reads").all()).toEqual([{ request_id: 0, tool: 'console_hosts' }]);
  });

  it('says so when the hub cannot read Access', async () => {
    const result = await run(testEnv(), 'console_hosts', {}, { reader: reader(APPS) });
    expect(isError(result)).toBe(true);
    expect(body(result).code).toBe('UNAVAILABLE');
    const failing: AccessReader = { ...reader(APPS), apps: async () => { throw new Error('502'); } };
    expect(body(await run(accessEnv(), 'console_probe', { id: 'RT-0255', host: 'checkin.vendor.example', path: '/mcp' }, { reader: failing })).code).toBe('UNAVAILABLE');
  });

  it('allows only listed paths, no query, no dot segments', () => {
    for (const ok of ['/', '/mcp', '/healthz', '/api/v1/health', '/webhooks/padorder/1', '/.well-known/openid-configuration', '/sso']) expect(isProbePath(ok)).toBe(true);
    for (const bad of ['', 'mcp', '/admin', '/api/../admin', '/api/x?token=1', '/api//x', '/Home/platform', `/api/${'a'.repeat(200)}`]) expect(isProbePath(bad)).toBe(false);
  });

  it('probes GET/HEAD with no credentials, no redirects followed, headers trimmed and queries hidden', async () => {
    const env = accessEnv();
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const fetcher = (async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return new Response('secret body', {
        status: 302,
        headers: { Location: 'https://team.cloudflareaccess.com/cdn-cgi/access/login/x?kid=1&redirect_url=%2F', 'Set-Cookie': 'a=b', 'Content-Type': 'text/html' },
      });
    }) as unknown as typeof fetch;
    const result = body(await run(env, 'console_probe', { id: 'RT-0255', host: 'EInvoice.vendor.example', path: '/api/v1/me', method: 'head' }, { reader: reader(APPS), fetcher }));
    expect(result).toMatchObject({
      request: 255, url: 'https://einvoice.vendor.example/api/v1/me', method: 'HEAD', status: 302,
      headers: { location: 'https://team.cloudflareaccess.com/cdn-cgi/access/login/x?…', 'content-type': 'text/html' },
    });
    expect(JSON.stringify(result)).not.toContain('secret body');
    expect(result.headers['set-cookie']).toBeUndefined();
    expect(calls[0]!.init.method).toBe('HEAD');
    expect(calls[0]!.init.redirect).toBe('manual');
    const sent = new Headers(calls[0]!.init.headers);
    expect(sent.has('authorization') || sent.has('cookie')).toBe(false);
    expect(raw(env).prepare("SELECT request_id, tool, attachment_id FROM inspect_reads").all())
      .toEqual([{ request_id: 255, tool: 'console_probe', attachment_id: 'HEAD einvoice.vendor.example/api/v1/me' }]);
  });

  it('refuses writes, unknown hosts, disallowed paths and a missing request id', async () => {
    const env = accessEnv();
    let called = 0;
    const fetcher = (async () => { called += 1; return new Response(null, { status: 200 }); }) as unknown as typeof fetch;
    const ports = { reader: reader(APPS), fetcher };
    expect(body(await run(env, 'console_probe', { id: 'RT-0255', host: 'checkin.vendor.example', path: '/mcp', method: 'POST' }, ports)).code).toBe('INVALID');
    expect(body(await run(env, 'console_probe', { id: 'RT-0255', host: 'evil.example.com', path: '/mcp' }, ports)).code).toBe('NOT_ALLOWED');
    expect(body(await run(env, 'console_probe', { id: 'RT-0255', host: 'checkin.vendor.example', path: '/admin/users' }, ports)).code).toBe('NOT_ALLOWED');
    expect(body(await run(env, 'console_probe', { id: 'RT-0255', host: 'https://checkin.vendor.example', path: '/mcp' }, ports)).code).toBe('INVALID');
    expect(body(await run(env, 'console_probe', { host: 'checkin.vendor.example', path: '/mcp' }, ports)).code).toBe('INVALID');
    expect(called).toBe(0);
  });

  it('caps console calls per hour', async () => {
    const env = accessEnv();
    const now = new Date().toISOString();
    for (let i = 0; i < CONSOLE_CALLS_PER_HOUR; i += 1) {
      raw(env).prepare("INSERT INTO inspect_reads (request_id, tool, attachment_id, actor, created_at) VALUES (1, 'console_probe', 'x', 'inspect', ?)").run(now);
    }
    const fetcher = (async () => new Response(null, { status: 200 })) as unknown as typeof fetch;
    expect(body(await run(env, 'console_probe', { id: 'RT-0255', host: 'checkin.vendor.example', path: '/mcp' }, { reader: reader(APPS), fetcher })).code).toBe('RATE_LIMITED');
  });

  it('shoots the bare host with no cookie and returns the hops, final page and picture', async () => {
    const env = accessEnv();
    const asked: string[] = [];
    const capture: ConsoleCapture = async (url, viewport) => {
      asked.push(`${url} ${viewport}`);
      return {
        png: new Uint8Array([0x89, 0x50]), hops: [{ url: 'https://checkin.vendor.example/', status: 302 }, { url: 'https://rt.test/login?…', status: 200 }],
        final_url: 'https://rt.test/login?…', blocked: [], seen: { path: 'https://rt.test/login?…', headings: ['Đăng nhập'], choices: [], buttons: [], rows: [], notes: [], text: 'Đăng nhập' },
      };
    };
    const result = blocks(await run(env, 'console_screenshot', { id: 'RT-0255', host: 'checkin.vendor.example' }, { reader: reader(APPS), capture }));
    expect(asked).toEqual(['https://checkin.vendor.example/ desktop']);
    const meta = JSON.parse(result[0]!.text!);
    expect(meta).toMatchObject({ request: 255, host: 'checkin.vendor.example', final_url: 'https://rt.test/login?…' });
    expect(meta.device).toContain('untrusted');
    expect(meta.hops).toHaveLength(2);
    expect(result[1]).toMatchObject({ type: 'image', mimeType: 'image/png' });
    expect(raw(env).prepare("SELECT tool, attachment_id FROM inspect_reads").all()).toEqual([{ tool: 'console_screenshot', attachment_id: 'checkin.vendor.example' }]);
  });

  it('hides the query of shown URLs', () => {
    expect(withoutQuery('https://rt.hubsite.example/oidc/authorize?state=s&nonce=n')).toBe('https://rt.hubsite.example/oidc/authorize?…');
    expect(withoutQuery('https://a.example/')).toBe('https://a.example/');
    expect(withoutQuery('not a url')).toBe('');
  });
});
