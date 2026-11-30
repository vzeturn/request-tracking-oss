import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '../src/env';
import worker from '../src/index';
import { saveProject, saveUser } from '../src/services/admin';
import { cleanSchema, cleanState } from '../src/services/libraryOnboarding';
import { handoverProject } from '../src/services/opsChannel';
import { createDeviceLink } from '../src/sessions';
import { OWNER, ctxOf, testEnv } from './d1';

/** Step-by-step customer onboarding (ADR 0042): admin gate, step-up at start/finish, no values kept, readiness enforced. */

const VAULT_KEY = btoa(String.fromCharCode(...new Uint8Array(32).map((_, i) => i + 1)));
const TOKEN = 'root-key-SECRET-12345';
const TEMP = 'Tmp-Pass-7Qx9-Zz';
const READ = ['library_overview', 'library_onboarding_schema', 'library_onboarding_state'];
const WRITE = ['library_onboarding_step'];

const exec = { waitUntil: (work: Promise<unknown>) => { void work.catch(() => undefined); }, passThroughOnException() {} };
const call = (env: Env, path: string, init: RequestInit = {}) =>
  (worker as { fetch: (r: Request, e: unknown, c: unknown) => Promise<Response> }).fetch(new Request(`https://rt.test${path}`, init), env, exec);
const raw = (env: Env) => (env.DB as unknown as { raw: { prepare: (sql: string) => { all: (...a: unknown[]) => unknown[] } } }).raw;

type ToolAnswer = { result?: Record<string, unknown> };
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
  const answer = answers[name];
  if (!answer) return Response.json({ jsonrpc: '2.0', id: body.id, result: { isError: true, content: [{ type: 'text', text: 'no such tool' }] } });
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
  await handoverProject(owner, {
    project_id: 'pad-order', mcp_url: 'https://ops.acme.example.com/mcp', mcp_token: TOKEN, read_tools: READ, write_tools: WRITE,
    summary: 'Dự án thử.', runbook: 'Dùng công cụ thư viện.', changes: 'Thêm tạo khách hàng.',
  });
  return env;
}

async function signIn(env: Env, email: string): Promise<string> {
  const response = await call(env, `/device/${await createDeviceLink(env, email, 'Laptop')}`);
  return (response.headers.get('Set-Cookie') ?? '').split(';')[0]!;
}
const json = (cookie: string, body: unknown): RequestInit => ({
  method: 'POST', headers: { Cookie: cookie, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
});
async function stepUp(env: Env, cookie: string): Promise<void> {
  expect((await call(env, '/api/library/stepup/code', json(cookie, {}))).status).toBe(200);
  const code = /(\d{6})/.exec(mails.at(-1)!.text)![1]!;
  expect((await call(env, '/api/library/stepup/code/verify', json(cookie, { code }))).status).toBe(200);
}

const STATE = {
  ok: true, onboarding_id: 'ob-1', name: 'Spa Hoa Sen', current_step: 'admin', completed_steps: ['company'],
  values: { company_name: 'Spa Hoa Sen', admin_password: 'leak-me', smtp_token: 'x' }, readiness: [{ id: 'dns', label: 'Tên miền', ok: false }], ready: false,
};

beforeEach(() => {
  answers = {
    library_onboarding_schema: { result: { steps: [
      { id: 'company', title: 'Doanh nghiệp', fields: [{ id: 'company_name', label: 'Tên', type: 'text', required: true }, { id: 'bad id!', label: 'x' }] },
      { id: 'admin', title: 'Quản trị', fields: [{ id: 'admin_email', label: 'E-mail', type: 'email' }, { id: 'weird', label: 'W', type: 'html' }] },
    ] } },
    library_onboarding_state: { result: { onboardings: [{ onboarding_id: 'ob-1', name: 'Spa Hoa Sen', current_step: 'admin', updated_at: '2026-11-19', ready: false }] } },
    library_onboarding_step: { result: STATE },
  };
  toolCalls = [];
  mails.length = 0;
  vi.stubGlobal('fetch', fakeFetch);
});

describe('onboarding', () => {
  it('cleans the schema and the state the project sends', () => {
    const schema = cleanSchema(answers.library_onboarding_schema!.result!);
    expect(schema.steps[0]!.fields.map((f) => f.id)).toEqual(['company_name']);
    expect(schema.steps[1]!.fields[1]!.type).toBe('text');
    const state = cleanState({ ...STATE, ready: true });
    expect(state.values).toEqual({ company_name: 'Spa Hoa Sen' });
    expect(state.ready).toBe(false);
    expect(() => cleanSchema({ steps: [] })).toThrow();
  });

  it('is for organisation admins only, including the reads', async () => {
    const env = await setup();
    const staff = await signIn(env, 'staff@acme.example');
    expect((await call(env, '/api/library/pad-order/onboarding/schema', { headers: { Cookie: staff } })).status).toBe(403);
    expect((await call(env, '/api/library/pad-order/onboarding', json(staff, { op: 'save', step_id: 'company', reason: 'Khách mới ký' }))).status).toBe(403);
    const admin = await signIn(env, 'admin@acme.example');
    const schema = await call(env, '/api/library/pad-order/onboarding/schema', { headers: { Cookie: admin } });
    expect(schema.status).toBe(200);
    expect(schema.headers.get('Cache-Control')).toBe('no-store');
    const list = await (await call(env, '/api/library/pad-order/onboarding', { headers: { Cookie: admin } })).json() as { onboardings: unknown[] };
    expect(list.onboardings).toHaveLength(1);
  });

  it('needs step-up to start and to finish, not for the steps in between; keeps no values', async () => {
    const env = await setup();
    const admin = await signIn(env, 'admin@acme.example');
    const start = { op: 'save', step_id: 'company', values: { company_name: 'Spa Hoa Sen', admin_password: 'Secret-123456' }, reason: 'Khách mới ký hợp đồng' };
    const refused = await call(env, '/api/library/pad-order/onboarding', json(admin, start));
    expect(((await refused.json()) as { code: string }).code).toBe('STEP_UP');
    expect((await call(env, '/api/library/pad-order/onboarding', json(admin, { ...start, reason: '' }))).status).toBe(400);
    await stepUp(env, admin);
    const started = await (await call(env, '/api/library/pad-order/onboarding', json(admin, start))).json() as { ok: boolean; state: { values: object } };
    expect(started.ok).toBe(true);
    expect(started.state.values).toEqual({ company_name: 'Spa Hoa Sen' });
    expect(toolCalls.at(-1)!.args).toMatchObject({ op: 'save', step_id: 'company', actor: 'admin@acme.example', values: start.values });

    // A later step on the same draft goes through without a new step-up even when the old one is stale.
    raw(env).prepare("UPDATE sessions SET stepup_at = ''").all();
    const next = await call(env, '/api/library/pad-order/onboarding', json(admin, { op: 'save', onboarding_id: 'ob-1', step_id: 'admin', values: { admin_email: 'a@b.vn' } }));
    expect(next.status).toBe(200);
    // Finishing does, and a project that is not ready cannot be finished.
    expect(((await (await call(env, '/api/library/pad-order/onboarding', json(admin, { op: 'finish', onboarding_id: 'ob-1' }))).json()) as { code: string }).code).toBe('STEP_UP');
    await stepUp(env, admin);
    const notReady = await (await call(env, '/api/library/pad-order/onboarding', json(admin, { op: 'finish', onboarding_id: 'ob-1' }))).json() as { ok: boolean; code: string };
    expect(notReady).toMatchObject({ ok: false, code: 'NOT_READY' });

    answers.library_onboarding_step = { result: { ...STATE, readiness: [{ id: 'dns', label: 'Tên miền', ok: true }], ready: true, temp_password: TEMP, admin_login: 'admin', console_url: 'https://spa.example.com' } };
    const done = await call(env, '/api/library/pad-order/onboarding', json(admin, { op: 'finish', onboarding_id: 'ob-1' }));
    expect(done.headers.get('Cache-Control')).toBe('no-store');
    expect(await done.json()).toMatchObject({ ok: true, temp_password: TEMP, admin_login: 'admin', console_url: 'https://spa.example.com' });

    const audit = raw(env).prepare('SELECT action, result, tenant_id, account_id FROM library_actions ORDER BY id').all();
    expect(audit).toEqual([
      { action: 'onboarding_save', result: 'ok', tenant_id: 'ob-1', account_id: 'company' },
      { action: 'onboarding_save', result: 'ok', tenant_id: 'ob-1', account_id: 'admin' },
      { action: 'onboarding_finish', result: 'failed', tenant_id: 'ob-1', account_id: '' },
      { action: 'onboarding_finish', result: 'ok', tenant_id: 'ob-1', account_id: '' },
    ]);
    const tables = raw(env).prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>;
    for (const { name } of tables) {
      const dump = JSON.stringify(raw(env).prepare(`SELECT * FROM "${name}"`).all());
      expect(dump, name).not.toContain(TEMP);
      expect(dump, name).not.toContain('Secret-123456');
    }
  });

  it('a dedicated project keeps its kind and an omitted kind is not reset', async () => {
    const env = await setup();
    const owner = ctxOf(env, OWNER);
    const kindOf = (list: Array<{ id: string; kind: string }>) => list.find((p) => p.id === 'pad-order')!.kind;
    expect(kindOf(await saveProject(owner, { id: 'pad-order', name: 'PDA Order', org: 'acme', kind: 'dedicated' } as never))).toBe('dedicated');
    expect(kindOf(await saveProject(owner, { id: 'pad-order', name: 'PDA Order', org: 'acme' } as never))).toBe('dedicated');
    await expect(saveProject(owner, { id: 'pad-order', name: 'PDA Order', org: 'acme', kind: 'other' } as never)).rejects.toThrow();
  });
});
