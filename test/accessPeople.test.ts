import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '../src/env';
import worker from '../src/index';
import { saveUser } from '../src/services/admin';
import { consoleUri, consolesFor, maskIp } from '../src/services/accessPeople';
import { createDeviceLink } from '../src/sessions';
import { OWNER, ctxOf, testEnv } from './d1';

/** Zero-trust accounts (RT-0228): org admins see their people's consoles, devices and sessions through Access. */

const exec = { waitUntil: (work: Promise<unknown>) => { void work.catch(() => undefined); }, passThroughOnException() {} };
const call = (env: Env, path: string, init: RequestInit = {}) =>
  (worker as { fetch: (r: Request, e: unknown, c: unknown) => Promise<Response> }).fetch(new Request(`https://rt.test${path}`, init), env, exec);

const APPS = [
  { name: 'PMS console', domain: 'demo.example/start', policies: [{ decision: 'allow', include: [{ email: { email: 'staff@acme.example' } }] }] },
  {
    name: 'Check-In console', domain: 'arrival.example/platform',
    destinations: [{ type: 'public', uri: 'arrival.example/platform' }, { type: 'public', uri: 'checkin-admin.brand.example/platform' }],
    policies: [{ decision: 'allow', include: [{ email_domain: { domain: 'acme.example' } }] }] },
  { name: 'Hub', domain: 'rt.example', policies: [{ decision: 'bypass', include: [{ everyone: {} }] }] },
];
const USERS = [{ id: 'u-staff', email: 'staff@acme.example', last_successful_login: '2026-11-18T10:00:00Z' }];
let seen: Array<{ url: string; auth: string }> = [];
let failUsers = false;

async function setup(extra: Partial<Env> = {}): Promise<Env> {
  const env = testEnv({ CF_ACCOUNT_ID: 'acct1', ACCESS_READ_TOKEN: 'read-SECRET', ACCESS_TEAM_DOMAIN: 'team.example', ...extra } as Partial<Env>);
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

const get = async (env: Env, cookie: string, path: string) => call(env, path, { headers: { Cookie: cookie } });

beforeEach(() => {
  seen = [];
  failUsers = false;
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (!url.startsWith('https://api.cloudflare.com/client/v4/accounts/acct1/access/')) throw new Error(`unexpected fetch ${url}`);
    seen.push({ url, auth: new Headers(init?.headers).get('Authorization') ?? '' });
    const path = url.slice('https://api.cloudflare.com/client/v4/accounts/acct1/access/'.length);
    const ok = (result: unknown) => Response.json({ success: true, result });
    if (path.startsWith('users?')) return failUsers ? Response.json({ success: false, errors: [{ code: 10000 }] }, { status: 403 }) : ok(USERS);
    if (path === 'apps') return ok(APPS);
    if (path === 'users/u-staff/active_sessions') {
      return ok([{ expiration: 1795000000, metadata: { iat: 1794000000, apps: { h1: { hostname: 'demo.example', name: 'PMS console' } } } }]);
    }
    if (path === 'users/u-staff/last_seen_identity') {
      return ok({ iat: 1794484083, geo: { country: 'VN' }, amr: ['onetimepin', 'hwk'], ip: '113.161.20.30', is_warp: false, device_id: 'secret-ish' });
    }
    if (path === 'users/u-staff/failed_logins') return ok([{ metadata: { datetime: '2026-11-17T08:00:00Z', app_name: 'PMS console' } }]);
    throw new Error(`unhandled ${path}`);
  }));
});
afterEach(() => { vi.unstubAllGlobals(); });

describe('zero-trust people', () => {
  it('lists the admin’s organisation with consoles and trust links, never another organisation', async () => {
    const env = await setup();
    const admin = await signIn(env, 'admin@acme.example');
    const body = await (await get(env, admin, '/api/library/people')).json() as {
      configured: boolean; launcher_url: string; enrol_url: string; people: Array<{ email: string; enrolled: boolean; last_login: string; consoles: Array<{ url: string }> }>;
    };
    expect(body.configured).toBe(true);
    expect(body.launcher_url).toBe('https://team.example');
    expect(body.enrol_url).toBe('https://team.example/AddMfaDevice');
    expect(body.people.map((p) => p.email).sort()).toEqual(['admin@acme.example', 'staff@acme.example']);
    const staff = body.people.find((p) => p.email === 'staff@acme.example')!;
    expect(staff.enrolled).toBe(true);
    expect(staff.last_login).toBe('2026-11-18T10:00:00.000Z');
    expect(staff.consoles.map((c) => c.url)).toEqual(['https://demo.example', 'https://arrival.example']);
    expect(seen.every((s) => s.auth === 'Bearer read-SECRET')).toBe(true);

    expect((await get(env, admin, '/api/library/people/admin%40sr.vn')).status).toBe(403);
    expect((await get(env, await signIn(env, 'staff@acme.example'), '/api/library/people')).status).toBe(403);
  });

  it('shows one person’s sessions, last device with a masked IP and failed sign-ins', async () => {
    const env = await setup();
    const admin = await signIn(env, 'admin@acme.example');
    const response = await get(env, admin, '/api/library/people/staff%40acme.example');
    expect(response.status).toBe(200);
    const text = await response.text();
    expect(text).not.toContain('113.161.20.30');
    expect(text).not.toContain('secret-ish');
    const detail = JSON.parse(text) as { sessions: unknown[]; last_seen: { ip: string; country: string; methods: string[] }; failed_logins: unknown[] };
    expect(detail.sessions).toEqual([{ console: 'PMS console', hostname: 'demo.example', issued_at: new Date(1794000000_000).toISOString(), expires_at: new Date(1795000000_000).toISOString() }]);
    expect(detail.last_seen).toMatchObject({ ip: '113.161.x.x', country: 'VN', methods: ['onetimepin', 'hwk'] });
    expect(detail.failed_logins).toEqual([{ at: '2026-11-17T08:00:00.000Z', console: 'PMS console' }]);
  });

  it('still lists people without the read token, and reports a Cloudflare failure instead of an empty list', async () => {
    const bare = await setup({ ACCESS_READ_TOKEN: undefined });
    const body = await (await get(bare, await signIn(bare, 'admin@acme.example'), '/api/library/people')).json() as { configured: boolean; people: unknown[] };
    expect(body.configured).toBe(false);
    expect(body.people).toHaveLength(2);
    expect(seen).toHaveLength(0);

    const env = await setup();
    failUsers = true;
    expect((await get(env, await signIn(env, 'admin@acme.example'), '/api/library/people')).status).toBe(502);
  });

  it('hands out the preferred-domain destination when the hub is configured for it', async () => {
    const env = await setup({ ACCESS_CONSOLE_DOMAIN: 'brand.example' } as Partial<Env>);
    const body = await (await get(env, await signIn(env, 'admin@acme.example'), '/api/library/people')).json() as {
      people: Array<{ email: string; consoles: Array<{ url: string }> }>;
    };
    const staff = body.people.find((p) => p.email === 'staff@acme.example')!;
    expect(staff.consoles.map((c) => c.url)).toEqual(['https://demo.example', 'https://checkin-admin.brand.example']);
  });

  it('matches consoles and masks addresses', () => {
    expect(consolesFor(APPS, 'boss@other.vn')).toEqual([]);
    expect(consoleUri(APPS[1]!, 'example')).toBe('arrival.example');
    expect(maskIp('2001:ee0:4f0:1::5')).toBe('2001:ee0::…');
    expect(maskIp('garbage')).toBe('');
  });
});
