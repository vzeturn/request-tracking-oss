import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '../src/env';
import worker from '../src/index';
import { saveUser } from '../src/services/admin';
import { createDeviceLink } from '../src/sessions';
import { OWNER, ctxOf, testEnv } from './d1';

/** "Cắt phiên" (ADR 0040): admins sign a person out of every Access-protected console, after step-up, audited. */

const exec = { waitUntil: (work: Promise<unknown>) => { void work.catch(() => undefined); }, passThroughOnException() {} };
const call = (env: Env, path: string, init: RequestInit = {}) =>
  (worker as { fetch: (r: Request, e: unknown, c: unknown) => Promise<Response> }).fetch(new Request(`https://rt.test${path}`, init), env, exec);
const raw = (env: Env) => (env.DB as unknown as { raw: { prepare: (sql: string) => { all: (...a: unknown[]) => unknown[] } } }).raw;
const json = (cookie: string, body: unknown): RequestInit => ({
  method: 'POST', headers: { Cookie: cookie, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
});

const mails: Array<{ to: string; text: string }> = [];
let revoked: Array<{ url: string; body: string; auth: string }> = [];
let cfAnswer: { status: number; body: unknown } = { status: 200, body: { success: true, result: true } };

async function setup(): Promise<Env> {
  const env = testEnv({
    EMAIL_FROM: 'rt@hubsite.example', CF_ACCOUNT_ID: 'acct1', ACCESS_REVOKE_TOKEN: 'revoke-SECRET',
    EMAIL: { send: async (message: { to: string; text: string }) => { mails.push(message); return {}; } } as never,
  } as Partial<Env>);
  const owner = ctxOf(env, OWNER);
  await saveUser(owner, { email: 'admin@acme.example', name: 'Quản trị Acme', org: 'acme', role: 'partner', active: true, org_admin: true });
  await saveUser(owner, { email: 'staff@acme.example', name: 'Nhân viên Acme', org: 'acme', role: 'partner', active: true });
  await saveUser(owner, { email: 'admin@sr.vn', name: 'Quản trị SR', org: 'sr', role: 'partner', active: true });
  return env;
}

async function signIn(env: Env, email: string): Promise<string> {
  const response = await call(env, `/device/${await createDeviceLink(env, email, 'Laptop')}`);
  return (response.headers.get('Set-Cookie') ?? '').split(';')[0]!;
}

async function stepUp(env: Env, cookie: string): Promise<void> {
  expect((await call(env, '/api/library/stepup/code', json(cookie, {}))).status).toBe(200);
  const code = /(\d{6})/.exec(mails.at(-1)!.text)![1]!;
  expect((await call(env, '/api/library/stepup/code/verify', json(cookie, { code }))).status).toBe(200);
}

const CUT = { email: 'staff@acme.example', reason: 'Mất máy tính xách tay' };

beforeEach(() => {
  revoked = [];
  mails.length = 0;
  cfAnswer = { status: 200, body: { success: true, result: true } };
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (!url.startsWith('https://api.cloudflare.com/')) throw new Error(`unexpected fetch ${url}`);
    revoked.push({ url, body: String(init?.body), auth: new Headers(init?.headers).get('Authorization') ?? '' });
    return Response.json(cfAnswer.body, { status: cfAnswer.status });
  }));
});
afterEach(() => { vi.unstubAllGlobals(); });

describe('cut console sessions', () => {
  it('lists only the admin’s organisation and refuses non-admins', async () => {
    const env = await setup();
    const admin = await signIn(env, 'admin@acme.example');
    const people = await (await call(env, '/api/library/sessions', { headers: { Cookie: admin } })).json() as Array<{ email: string }>;
    expect(people.map((p) => p.email).sort()).toEqual(['admin@acme.example', 'staff@acme.example']);
    const staff = await signIn(env, 'staff@acme.example');
    expect((await call(env, '/api/library/sessions', { headers: { Cookie: staff } })).status).toBe(403);
    expect((await call(env, '/api/library/sessions/revoke', json(staff, CUT))).status).toBe(403);
  });

  it('needs a step-up, then revokes through Access and audits it', async () => {
    const env = await setup();
    const admin = await signIn(env, 'admin@acme.example');
    const first = await call(env, '/api/library/sessions/revoke', json(admin, CUT));
    expect(first.status).toBe(403);
    expect(JSON.stringify(await first.json())).toContain("STEP_UP");
    expect(revoked).toHaveLength(0);

    await stepUp(env, admin);
    const ok = await call(env, '/api/library/sessions/revoke', json(admin, CUT));
    expect(ok.status).toBe(200);
    expect(revoked).toEqual([{
      url: 'https://api.cloudflare.com/client/v4/accounts/acct1/access/organizations/revoke_user',
      body: JSON.stringify({ email: 'staff@acme.example' }), auth: 'Bearer revoke-SECRET',
    }]);
    const rows = raw(env).prepare("SELECT actor, org, project_id, account_id, action, result FROM library_actions").all();
    expect(rows).toEqual([{ actor: 'admin@acme.example', org: 'acme', project_id: 'access', account_id: 'staff@acme.example', action: 'revoke_sessions', result: 'ok' }]);
    const people = await (await call(env, '/api/library/sessions', { headers: { Cookie: admin } })).json() as Array<{ email: string; last_cut_at: string }>;
    expect(people.find((p) => p.email === 'staff@acme.example')?.last_cut_at).not.toBe('');
  });

  it('never reaches another organisation, and records a refusal from Cloudflare', async () => {
    const env = await setup();
    const admin = await signIn(env, 'admin@acme.example');
    await stepUp(env, admin);
    expect((await call(env, '/api/library/sessions/revoke', json(admin, { ...CUT, email: 'admin@sr.vn' }))).status).toBe(403);
    expect((await call(env, '/api/library/sessions/revoke', json(admin, { ...CUT, reason: 'x' }))).status).toBe(400);
    cfAnswer = { status: 403, body: { success: false, errors: [{ code: 10000, message: 'Authentication error' }] } };
    expect((await call(env, '/api/library/sessions/revoke', json(admin, CUT))).status).toBe(502);
    expect(raw(env).prepare('SELECT result, error_code FROM library_actions').all()).toEqual([{ result: 'failed', error_code: 'ACCESS_REFUSED' }]);
  });
});
