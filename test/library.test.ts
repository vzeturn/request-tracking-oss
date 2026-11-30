import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { toolsetFor } from '../src/ai/opsAgent';
import type { Env } from '../src/env';
import worker from '../src/index';
import { saveUser } from '../src/services/admin';
import { ACTIONS_PER_HOUR } from '../src/services/libraryActions';
import { handoverProject, loadOpsChannel } from '../src/services/opsChannel';
import { buildSystem } from '../src/services/opsAgent';
import { createDeviceLink } from '../src/sessions';
import { OWNER, ctxOf, testEnv } from './d1';

/** Thư viện dự án (ADR 0039): org scoping, admin + step-up gate, rate limit, one-time password, live errors. */

const VAULT_KEY = btoa(String.fromCharCode(...new Uint8Array(32).map((_, i) => i + 1)));
const TOKEN = 'root-key-SECRET-12345';
const TEMP = 'Tmp-Pass-7Qx9-Zz';
const LIB_READ = ['library_overview', 'library_tenants', 'library_accounts'];
const LIB_WRITE = ['library_account_action'];

const exec = { waitUntil: (work: Promise<unknown>) => { void work.catch(() => undefined); }, passThroughOnException() {} };
const call = (env: Env, path: string, init: RequestInit = {}) =>
  (worker as { fetch: (r: Request, e: unknown, c: unknown) => Promise<Response> }).fetch(new Request(`https://rt.test${path}`, init), env, exec);
const raw = (env: Env) => (env.DB as unknown as { raw: { prepare: (sql: string) => { all: (...a: unknown[]) => unknown[]; get: (...a: unknown[]) => unknown } } }).raw;

/** A fake project ops MCP: answers per tool, records the arguments it got. */
type ToolAnswer = { result?: Record<string, unknown>; error?: string; status?: number };
let answers: Record<string, ToolAnswer> = {};
let toolCalls: Array<{ name: string; args: Record<string, unknown> }> = [];
const fakeFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  if (!url.startsWith('https://ops.')) throw new Error(`unexpected fetch ${url}`);
  const body = JSON.parse(String(init?.body ?? '{}')) as { id?: number; method: string; params?: { name: string; arguments: Record<string, unknown> } };
  if (body.method === 'initialize') return Response.json({ jsonrpc: '2.0', id: body.id, result: {} }, { headers: { 'Mcp-Session-Id': 's1' } });
  if (body.method.startsWith('notifications/')) return new Response(null, { status: 202 });
  const name = body.params!.name;
  toolCalls.push({ name, args: body.params!.arguments });
  const answer = answers[name] ?? { error: 'no such tool' };
  if (answer.status) return new Response('boom', { status: answer.status });
  if (answer.error) return Response.json({ jsonrpc: '2.0', id: body.id, result: { isError: true, content: [{ type: 'text', text: answer.error }] } });
  return Response.json({ jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text: JSON.stringify(answer.result) }] } });
});

const mails: Array<{ to: string; text: string }> = [];
async function setup(): Promise<Env> {
  const env = testEnv({
    OPS_VAULT_KEY: VAULT_KEY, EMAIL_FROM: 'rt@hubsite.example',
    EMAIL: { send: async (message: { to: string; text: string }) => { mails.push(message); return {}; } } as never,
  } as Partial<Env>);
  const owner = ctxOf(env, OWNER);
  await saveUser(owner, { email: 'admin@acme.example', name: 'Quản trị Acme', org: 'acme', role: 'partner', active: true, org_admin: true });
  await saveUser(owner, { email: 'staff@acme.example', name: 'Nhân viên Acme', org: 'acme', role: 'partner', active: true });
  await saveUser(owner, { email: 'admin@sr.vn', name: 'Quản trị SR', org: 'sr', role: 'partner', active: true, org_admin: true });
  for (const [project, host] of [['pad-order', 'ops.acme'], ['site-backup', 'ops.sr']] as const) {
    await handoverProject(owner, {
      project_id: project, mcp_url: `https://${host}.example.com/mcp`, mcp_token: TOKEN, read_tools: LIB_READ, write_tools: LIB_WRITE,
      summary: 'Dự án thử.', runbook: 'Dùng công cụ thư viện.', changes: 'Thêm thư viện.',
    });
  }
  return env;
}

async function signIn(env: Env, email: string): Promise<string> {
  const response = await call(env, `/device/${await createDeviceLink(env, email, 'Laptop')}`);
  return (response.headers.get('Set-Cookie') ?? '').split(';')[0]!;
}

const json = (cookie: string, body: unknown): RequestInit => ({
  method: 'POST', headers: { Cookie: cookie, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
});

/** Steps the session up with the e-mailed code, as the browser would. */
async function stepUp(env: Env, cookie: string): Promise<void> {
  expect((await call(env, '/api/library/stepup/code', json(cookie, {}))).status).toBe(200);
  const code = /(\d{6})/.exec(mails.at(-1)!.text)![1]!;
  expect((await call(env, '/api/library/stepup/code/verify', json(cookie, { code }))).status).toBe(200);
}

const RESET = { scope: 'tenant', tenant_id: 't-1', account_id: 'acc-9', action: 'reset_password', reason: 'Khách quên mật khẩu' };

beforeEach(() => {
  answers = {
    library_overview: { result: { console_url: 'https://console.example.com', environment: 'production', version: '1.2.3', status: 'ok', tenants_count: 2, password_hash: 'x' } },
    library_tenants: { result: { tenants: [{ tenant_id: 't-1', name: 'Khách 1', hosts: ['a.example.com'], status: 'active', plan: null, created_at: '2026-01-01' }], next_cursor: null } },
    library_accounts: { result: { accounts: [{ account_id: 'acc-9', login: 'le', display_name: 'Lễ tân', email: null, role: 'admin', active: true, locked: false, mfa_enabled: true, passkeys: 1, last_sign_in_at: null, password_hash: 'secret-hash' }] } },
    library_account_action: { result: { ok: true, account_id: 'acc-9', temp_password: TEMP, must_change: true, sessions_revoked: true } },
  };
  toolCalls = [];
  mails.length = 0;
  vi.stubGlobal('fetch', fakeFetch);
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('library reads', () => {
  it('lists only the viewer’s organisation and hides another organisation’s project (404)', async () => {
    const env = await setup();
    const cookie = await signIn(env, 'admin@acme.example');
    const index = await (await call(env, '/api/library', { headers: { Cookie: cookie } })).json() as { org_admin: boolean; projects: Array<{ id: string; can_act: boolean }> };
    expect(index.org_admin).toBe(true);
    expect(index.projects.map((p) => p.id)).toContain('pad-order');
    expect(index.projects.map((p) => p.id)).not.toContain('site-backup');
    expect(index.projects.find((p) => p.id === 'pad-order')!.can_act).toBe(true);
    for (const path of ['/api/library/site-backup/overview', '/api/library/site-backup/tenants', '/api/library/site-backup/accounts?scope=platform']) {
      expect((await call(env, path, { headers: { Cookie: cookie } })).status).toBe(404);
    }
    await stepUp(env, cookie);
    expect((await call(env, '/api/library/site-backup/actions', json(cookie, RESET))).status).toBe(404);
    expect(toolCalls).toEqual([]);
  });

  it('passes only contract fields from the live answer', async () => {
    const env = await setup();
    const cookie = await signIn(env, 'staff@acme.example');
    const overview = await call(env, '/api/library/pad-order/overview', { headers: { Cookie: cookie } });
    expect(overview.status).toBe(200);
    expect(await overview.json()).toEqual({ console_url: 'https://console.example.com', environment: 'production', version: '1.2.3', status: 'ok', tenants_count: 2, notes: '', customer_name: '', deployments: [] });
    const accounts = await call(env, '/api/library/pad-order/accounts?scope=tenant&tenant_id=t-1', { headers: { Cookie: cookie } });
    const text = await accounts.text();
    expect(text).toContain('acc-9');
    expect(text).not.toContain('secret-hash');
    expect(toolCalls.at(-1)).toEqual({ name: 'library_accounts', args: { scope: 'tenant', tenant_id: 't-1' } });
  });

  it('surfaces a failing project as an error, never as an empty list', async () => {
    const env = await setup();
    const cookie = await signIn(env, 'staff@acme.example');
    answers.library_tenants = { status: 500 };
    const down = await call(env, '/api/library/pad-order/tenants', { headers: { Cookie: cookie } });
    expect(down.status).toBe(502);
    expect(((await down.json()) as { code: string }).code).toBe('PROJECT_UNREACHABLE');
    answers.library_accounts = { error: `database is down, key ${TOKEN}` };
    const failing = await call(env, '/api/library/pad-order/accounts?scope=platform', { headers: { Cookie: cookie } });
    expect(failing.status).toBe(502);
    const body = await failing.text();
    expect(body).toContain('PROJECT_ERROR');
    expect(body).not.toContain(TOKEN);
    answers.library_tenants = { result: { tenants: 'nope' } };
    expect((await call(env, '/api/library/pad-order/tenants', { headers: { Cookie: cookie } })).status).toBe(502);
  });
});

describe('library actions', () => {
  it('refuses a partner who is not an organisation admin (403)', async () => {
    const env = await setup();
    const cookie = await signIn(env, 'staff@acme.example');
    const response = await call(env, '/api/library/pad-order/actions', json(cookie, RESET));
    expect(response.status).toBe(403);
    expect(((await response.json()) as { code: string }).code).toBe('FORBIDDEN');
    expect((await call(env, '/api/library/stepup/code', json(cookie, {}))).status).toBe(403);
    expect((await call(env, '/api/library/audit', { headers: { Cookie: cookie } })).status).toBe(403);
    expect(toolCalls).toEqual([]);
  });

  it('needs a fresh step-up bound to the session (403 STEP_UP)', async () => {
    const env = await setup();
    const cookie = await signIn(env, 'admin@acme.example');
    const missing = await call(env, '/api/library/pad-order/actions', json(cookie, RESET));
    expect(missing.status).toBe(403);
    expect(((await missing.json()) as { code: string }).code).toBe('STEP_UP');
    await stepUp(env, cookie);
    // Another browser of the same person has not stepped up.
    const other = await signIn(env, 'admin@acme.example');
    expect((await call(env, '/api/library/pad-order/actions', json(other, RESET))).status).toBe(403);
    // Six minutes later the step-up is stale.
    raw(env).prepare("UPDATE sessions SET stepup_at = ? WHERE stepup_at != ''").get(new Date(Date.now() - 6 * 60_000).toISOString());
    const stale = await call(env, '/api/library/pad-order/actions', json(cookie, RESET));
    expect(stale.status).toBe(403);
    expect(((await stale.json()) as { code: string }).code).toBe('STEP_UP');
    expect(toolCalls).toEqual([]);
  });

  it('returns the temporary password once, uncached, and stores or logs it nowhere', async () => {
    const env = await setup();
    const logs: string[] = [];
    for (const level of ['log', 'info', 'warn', 'error'] as const) {
      vi.spyOn(console, level).mockImplementation((...args: unknown[]) => { logs.push(args.map(String).join(' ')); });
    }
    const cookie = await signIn(env, 'admin@acme.example');
    await stepUp(env, cookie);
    const response = await call(env, '/api/library/pad-order/actions', json(cookie, RESET));
    expect(response.status).toBe(200);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    const result = await response.json() as { ok: boolean; temp_password: string; audit_id: number };
    expect(result).toMatchObject({ ok: true, temp_password: TEMP });
    expect(toolCalls.at(-1)).toEqual({
      name: 'library_account_action',
      args: { scope: 'tenant', tenant_id: 't-1', account_id: 'acc-9', action: 'reset_password', reason: 'Khách quên mật khẩu', actor: 'admin@acme.example' },
    });
    const audit = raw(env).prepare('SELECT * FROM library_actions').all() as Array<Record<string, unknown>>;
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ actor: 'admin@acme.example', org: 'acme', result: 'ok', action: 'reset_password', account_id: 'acc-9' });
    const tables = raw(env).prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>;
    for (const { name } of tables) {
      expect(JSON.stringify(raw(env).prepare(`SELECT * FROM "${name}"`).all()), name).not.toContain(TEMP);
    }
    expect(logs.join('\n')).not.toContain(TEMP);
    expect(logs.join('\n')).toContain('temp_password_issued');
    const listed = await call(env, '/api/library/audit', { headers: { Cookie: cookie } });
    expect(await listed.text()).not.toContain(TEMP);
  });

  it('records UNSUPPORTED and greys the action out', async () => {
    const env = await setup();
    answers.library_account_action = { result: { ok: false, code: 'UNSUPPORTED' } };
    const cookie = await signIn(env, 'admin@acme.example');
    await stepUp(env, cookie);
    const response = await call(env, '/api/library/pad-order/actions', json(cookie, { ...RESET, action: 'reset_mfa' }));
    expect(await response.json()).toMatchObject({ ok: false, code: 'UNSUPPORTED' });
    const index = await (await call(env, '/api/library', { headers: { Cookie: cookie } })).json() as { projects: Array<{ id: string; unsupported: string[] }> };
    expect(index.projects.find((p) => p.id === 'pad-order')!.unsupported).toEqual(['tenant:reset_mfa']);
  });

  it(`allows ${ACTIONS_PER_HOUR} actions per user per hour`, async () => {
    const env = await setup();
    const cookie = await signIn(env, 'admin@acme.example');
    await stepUp(env, cookie);
    for (let i = 0; i < ACTIONS_PER_HOUR; i += 1) {
      expect((await call(env, '/api/library/pad-order/actions', json(cookie, RESET))).status).toBe(200);
    }
    const limited = await call(env, '/api/library/pad-order/actions', json(cookie, RESET));
    expect(limited.status).toBe(429);
    expect(((await limited.json()) as { code: string }).code).toBe('RATE_LIMITED');
    expect(toolCalls.filter((c) => c.name === 'library_account_action')).toHaveLength(ACTIONS_PER_HOUR);
  });

  it('scopes the audit: an organisation admin sees their own organisation only', async () => {
    const env = await setup();
    const acme = await signIn(env, 'admin@acme.example');
    const sr = await signIn(env, 'admin@sr.vn');
    await stepUp(env, acme);
    await stepUp(env, sr);
    expect((await call(env, '/api/library/pad-order/actions', json(acme, RESET))).status).toBe(200);
    expect((await call(env, '/api/library/site-backup/actions', json(sr, RESET))).status).toBe(200);
    const mine = await (await call(env, '/api/library/audit', { headers: { Cookie: acme } })).json() as Array<{ project_id: string }>;
    expect(mine.map((r) => r.project_id)).toEqual(['pad-order']);
  });
});

describe('the hub AI never resets accounts', () => {
  it('drops library_account_action from the ops agent toolset and prompt', async () => {
    const env = await setup();
    const channel = (await loadOpsChannel(env, 'pad-order'))!;
    const [toolset] = toolsetFor(channel.policy) as Array<{ configs: Record<string, unknown> }>;
    expect(Object.keys(toolset!.configs)).toEqual(LIB_READ);
    expect(buildSystem(channel, 'PDA Order')).not.toContain('library_account_action');
  });
});

describe('org admin flag', () => {
  it('is set by the owner for partners only and cleared on an org change', async () => {
    const env = await setup();
    const owner = ctxOf(env, OWNER);
    const flag = (email: string) => (raw(env).prepare('SELECT org_admin FROM users WHERE email = ?').get(email) as { org_admin: number }).org_admin;
    expect(flag('admin@acme.example')).toBe(1);
    await saveUser(owner, { email: 'admin@acme.example', name: 'Quản trị Acme', org: 'acme', role: 'partner', active: true });
    expect(flag('admin@acme.example')).toBe(1);
    await saveUser(owner, { email: 'admin@acme.example', name: 'Quản trị Acme', org: 'sr', role: 'partner', active: true });
    expect(flag('admin@acme.example')).toBe(0);
    await saveUser(owner, { email: 'xem@acme.example', name: 'Xem', org: 'acme', role: 'viewer', active: true, org_admin: true });
    expect(flag('xem@acme.example')).toBe(0);
  });
});
