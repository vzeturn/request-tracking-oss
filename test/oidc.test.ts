import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DatabaseSync } from 'node:sqlite';
import type { Env } from '../src/env';
import worker, { safeNext } from '../src/index';
import { saveUser } from '../src/services/admin';
import { createDeviceLink } from '../src/sessions';
import { verifyHubJwt } from '../src/oidc';
import { OWNER, ctxOf, testEnv } from './d1';

/** RT-0255: the hub as OIDC provider for the consoles' Access apps, and trust links that land on /consoles. */

const exec = { waitUntil: (work: Promise<unknown>) => { void work.catch(() => undefined); }, passThroughOnException() {} };
const call = (env: Env, path: string, init: RequestInit = {}) =>
  (worker as { fetch: (r: Request, e: unknown, c: unknown) => Promise<Response> }).fetch(new Request(`https://rt.test${path}`, init), env, exec);
const raw = (env: Env) => (env.DB as unknown as { raw: DatabaseSync }).raw;
const CALLBACK = 'https://team.example/cdn-cgi/access/callback';
let signingKey = '';

beforeAll(async () => {
  const pair = await crypto.subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify']) as CryptoKeyPair;
  signingKey = JSON.stringify({ ...(await crypto.subtle.exportKey('jwk', pair.privateKey)), kid: 'k1' });
});

const APPS = [
  { name: 'Acme E-Invoice console SSO', domain: 'einvoice.brand.example/sso', destinations: [{ type: 'public', uri: 'einvoice.brand.example/sso' }],
    policies: [{ decision: 'allow', include: [{ email: { email: 'staff@acme.example' } }] }] },
];
beforeEach(() => {
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url === 'https://api.cloudflare.com/client/v4/accounts/acct1/access/apps') return Response.json({ success: true, result: APPS });
    throw new Error(`unexpected fetch ${url}`);
  }));
});
afterEach(() => { vi.unstubAllGlobals(); });

async function setup(): Promise<Env> {
  const env = testEnv({
    OIDC_CLIENT_ID: 'cf-access', OIDC_CLIENT_SECRET: 'client-SECRET', OIDC_SIGNING_KEY: signingKey,
    CF_ACCOUNT_ID: 'acct1', ACCESS_READ_TOKEN: 'read', ACCESS_CONSOLE_DOMAIN: 'brand.example',
  } as Partial<Env>);
  const owner = ctxOf(env, OWNER);
  await saveUser(owner, { email: 'admin@acme.example', name: 'Quản trị Acme', org: 'acme', role: 'partner', active: true, org_admin: true });
  await saveUser(owner, { email: 'staff@acme.example', name: 'Nhân viên Acme', org: 'acme', role: 'partner', active: true });
  await saveUser(owner, { email: 'admin@sr.vn', name: 'Quản trị SR', org: 'sr', role: 'partner', active: true, org_admin: true });
  return env;
}
const cookieOf = (response: Response): string => (response.headers.get('Set-Cookie') ?? '').split(';')[0]!;
const signIn = async (env: Env, email: string) => cookieOf(await call(env, `/device/${await createDeviceLink(env, email, 'Laptop')}`));
const authorizePath = (extra: Record<string, string> = {}) => `/oidc/authorize?${new URLSearchParams({
  client_id: 'cf-access', redirect_uri: CALLBACK, response_type: 'code', scope: 'openid email profile', state: 'st-1', nonce: 'n-1', ...extra,
})}`;
const tokenCall = (env: Env, form: Record<string, string>, auth = `Basic ${btoa('cf-access:client-SECRET')}`) => call(env, '/oidc/token', {
  method: 'POST', headers: { Authorization: auth, 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(form).toString(),
});

describe('hub OIDC provider', () => {
  it('publishes discovery and the public key only', async () => {
    const env = await setup();
    const config = await (await call(env, '/.well-known/openid-configuration')).json() as Record<string, unknown>;
    expect(config).toMatchObject({ issuer: 'https://rt.test', authorization_endpoint: 'https://rt.test/oidc/authorize', jwks_uri: 'https://rt.test/oidc/jwks' });
    const keys = await (await call(env, '/oidc/jwks')).json() as { keys: Array<Record<string, string>> };
    expect(keys.keys).toHaveLength(1);
    expect(keys.keys[0]).toMatchObject({ kty: 'RSA', kid: 'k1', alg: 'RS256' });
    expect(keys.keys[0]).not.toHaveProperty('d');
  });

  it('sends a browser without a hub session to /login and back', async () => {
    const env = await setup();
    const response = await call(env, authorizePath());
    expect(response.status).toBe(302);
    const location = response.headers.get('Location')!;
    expect(location.startsWith('/login?next=')).toBe(true);
    const next = decodeURIComponent(location.slice('/login?next='.length));
    expect(safeNext(next)).toBe(next);
    expect(safeNext('/oidc/authorize?x=1\r\nSet-Cookie: a')).toBe('/');
    expect(safeNext('//evil.example')).toBe('/');
  });

  it('refuses an unknown client or redirect without redirecting', async () => {
    const env = await setup();
    expect((await call(env, authorizePath({ client_id: 'other' }))).status).toBe(400);
    expect((await call(env, authorizePath({ redirect_uri: 'https://evil.example/cb' }))).status).toBe(400);
  });

  it('signs a hub session into Access with a one-time code and a verifiable id_token', async () => {
    const env = await setup();
    const cookie = await signIn(env, 'staff@acme.example');
    const verifier = 'v'.repeat(50);
    const challenge = btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)))))
      .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    const response = await call(env, authorizePath({ code_challenge: challenge, code_challenge_method: 'S256' }), { headers: { Cookie: cookie } });
    expect(response.status).toBe(302);
    const target = new URL(response.headers.get('Location')!);
    expect(`${target.origin}${target.pathname}`).toBe(CALLBACK);
    expect(target.searchParams.get('state')).toBe('st-1');
    // Cloudflare Access sends a state of ~1.3 KB.
    const long = new URL((await call(env, authorizePath({ state: 's'.repeat(1400) }), { headers: { Cookie: cookie } })).headers.get('Location')!);
    expect(long.searchParams.get('code')).toMatch(/^[0-9a-f]{64}$/);
    const code = target.searchParams.get('code')!;
    expect(code).toMatch(/^[0-9a-f]{64}$/);

    expect((await tokenCall(env, { grant_type: 'authorization_code', code, redirect_uri: CALLBACK, code_verifier: verifier }, `Basic ${btoa('cf-access:wrong')}`)).status).toBe(401);
    const good = await tokenCall(env, { grant_type: 'authorization_code', code, redirect_uri: CALLBACK, code_verifier: verifier });
    expect(good.status).toBe(200);
    const tokens = await good.json() as { id_token: string; access_token: string };
    const claims = await verifyHubJwt(env, tokens.id_token, 'cf-access');
    expect(claims).toMatchObject({ iss: 'https://rt.test', sub: 'staff@acme.example', email: 'staff@acme.example', email_verified: true, nonce: 'n-1' });
    const info = await call(env, '/oidc/userinfo', { headers: { Authorization: `Bearer ${tokens.access_token}` } });
    expect(await info.json()).toMatchObject({ email: 'staff@acme.example' });
    expect((await call(env, '/oidc/userinfo', { headers: { Authorization: `Bearer ${tokens.id_token}` } })).status).toBe(401);
    // One-time: the same code is refused the second time.
    expect((await tokenCall(env, { grant_type: 'authorization_code', code, redirect_uri: CALLBACK, code_verifier: verifier })).status).toBe(400);
  });

  it('refuses a wrong PKCE verifier and a deactivated account', async () => {
    const env = await setup();
    const cookie = await signIn(env, 'staff@acme.example');
    const first = new URL((await call(env, authorizePath({ code_challenge: 'a'.repeat(43), code_challenge_method: 'S256' }), { headers: { Cookie: cookie } })).headers.get('Location')!);
    expect((await tokenCall(env, { grant_type: 'authorization_code', code: first.searchParams.get('code')!, redirect_uri: CALLBACK, code_verifier: 'b'.repeat(50) })).status).toBe(400);
    const second = new URL((await call(env, authorizePath(), { headers: { Cookie: cookie } })).headers.get('Location')!);
    raw(env).prepare("UPDATE users SET active = 0 WHERE email = 'staff@acme.example'").run();
    expect((await tokenCall(env, { grant_type: 'authorization_code', code: second.searchParams.get('code')!, redirect_uri: CALLBACK })).status).toBe(400);
  });
});

describe('trust links', () => {
  const post = (env: Env, cookie: string, body: unknown) => call(env, '/api/library/people/trust-link', {
    method: 'POST', headers: { Cookie: cookie, 'Content-Type': 'application/json', Origin: 'https://rt.test' }, body: JSON.stringify(body),
  });
  const stepUp = (env: Env) => raw(env).prepare("UPDATE sessions SET stepup_at = ?, stepup_method = 'passkey'").run(new Date().toISOString());

  it('needs a fresh step-up, stays in the admin’s organisation and lands on the console hosts', async () => {
    const env = await setup();
    const admin = await signIn(env, 'admin@acme.example');
    expect((await post(env, admin, { email: 'staff@acme.example' })).status).toBe(403);
    stepUp(env);
    const made = await post(env, admin, { email: 'staff@acme.example' });
    expect(made.status).toBe(200);
    const link = await made.json() as { url: string; consoles: Array<{ url: string }> };
    expect(link.url).toMatch(/^https:\/\/rt\.test\/device\/[0-9a-f]{64}$/);
    expect(link.consoles.map((c) => c.url)).toEqual(['https://einvoice.brand.example']);
    const sr = await signIn(env, 'admin@sr.vn');
    stepUp(env);
    expect((await post(env, sr, { email: 'staff@acme.example' })).status).toBe(403);

    const opened = await call(env, link.url.replace('https://rt.test', ''));
    expect(opened.status).toBe(302);
    expect(opened.headers.get('Location')).toBe('/consoles');
    expect(opened.headers.get('Set-Cookie')).toMatch(/Max-Age=31536000/);
    const landing = await call(env, '/consoles', { headers: { Cookie: cookieOf(opened) } });
    const html = await landing.text();
    expect(html).toContain('href="https://einvoice.brand.example"');
    expect(html).not.toContain('/sso');
    const audit = raw(env).prepare("SELECT action, account_id FROM library_actions WHERE action = 'trust_link'").all();
    expect(audit).toHaveLength(1);
  });
});
