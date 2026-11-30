import { describe, expect, it } from 'vitest';
import worker from '../src/index';
import { createDeviceLink } from '../src/sessions';
import { userActor } from '../src/auth';
import { testEnv } from './d1';

const exec = { waitUntil: (work: Promise<unknown>) => { void work.catch(() => undefined); }, passThroughOnException() {} };
const call = (env: unknown, path: string, init: RequestInit = {}) =>
  (worker as { fetch: (r: Request, e: unknown, c: unknown) => Promise<Response> }).fetch(new Request(`https://rt.test${path}`, init), env, exec);
const cookieOf = (response: Response): string => (response.headers.get('Set-Cookie') ?? '').split(';')[0]!;

describe('sessions', () => {
  it('refuses the API without a session and /login without an Access identity', async () => {
    const env = testEnv();
    expect((await call(env, '/api/me')).status).toBe(401);
    expect((await call(env, '/login')).status).toBe(401);
    expect((await call(env, '/api/me', { headers: { Cookie: `rt_session=${'a'.repeat(64)}` } })).status).toBe(401);
  });

  it('signs a browser in with a device link exactly once, and revoking ends it', async () => {
    const env = testEnv();
    await userActor(env, 'owner@example.com');
    const code = await createDeviceLink(env, 'owner@example.com', 'iMac');

    const first = await call(env, `/device/${code}`);
    expect(first.status).toBe(302);
    expect(first.headers.get('Set-Cookie')).toMatch(/HttpOnly; Secure; SameSite=Lax/);
    const cookie = cookieOf(first);
    expect((await call(env, `/device/${code}`)).status).toBe(410);

    const me = await (await call(env, '/api/me', { headers: { Cookie: cookie } })).json() as { user: { email: string; role: string } };
    expect(me.user).toMatchObject({ email: 'owner@example.com', role: 'owner' });

    const devices = await (await call(env, '/api/admin/devices', { headers: { Cookie: cookie } })).json() as { id: number; label: string; kind: string }[];
    expect(devices).toMatchObject([{ label: 'iMac', kind: 'device' }]);
    const made = await (await call(env, '/api/admin/device-links', {
      method: 'POST', headers: { Cookie: cookie, 'Content-Type': 'application/json' }, body: JSON.stringify({ label: 'MacBook' }),
    })).json() as { url: string };
    expect(made.url).toMatch(/^https:\/\/rt\.test\/device\/[0-9a-f]{64}$/);

    await call(env, `/api/admin/devices/${devices[0]!.id}/revoke`, { method: 'POST', headers: { Cookie: cookie } });
    expect((await call(env, '/api/me', { headers: { Cookie: cookie } })).status).toBe(401);
  });

  it('logout ends the session and clears the cookie', async () => {
    const env = testEnv();
    await userActor(env, 'owner@example.com');
    const cookie = cookieOf(await call(env, `/device/${await createDeviceLink(env, 'owner@example.com', 'iMac')}`));
    const out = await call(env, '/logout', { headers: { Cookie: cookie } });
    expect(out.status).toBe(302);
    expect(out.headers.get('Set-Cookie')).toMatch(/Max-Age=0/);
    expect((await call(env, '/api/me', { headers: { Cookie: cookie } })).status).toBe(401);
  });

  it('refuses a device link for a deactivated user and a partner asking for one', async () => {
    const env = testEnv({ ENVIRONMENT: 'dev', DEV_USER_EMAIL: 'owner@example.com' } as never);
    await call(env, '/api/admin/users', {
      method: 'PUT', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'p@acme.example', name: 'Partner', org: 'acme', role: 'partner', active: true }),
    });
    const asPartner = await call(env, '/api/admin/device-links', {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Dev-User': 'p@acme.example' }, body: JSON.stringify({ label: 'Laptop' }),
    });
    expect(asPartner.status).toBe(403);
    const code = await createDeviceLink(env, 'p@acme.example', 'Laptop');
    await call(env, '/api/admin/users', {
      method: 'PUT', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'p@acme.example', name: 'Partner', org: 'acme', role: 'partner', active: false }),
    });
    expect((await call(env, `/device/${code}`)).status).toBe(410);
  });
});
