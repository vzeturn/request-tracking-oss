import { describe, expect, it } from 'vitest';
import worker from '../src/index';
import { fingerprintOf, sha256Hex } from '../src/services/sync';
import { testEnv } from './d1';

const exec = { waitUntil: (work: Promise<unknown>) => { void work.catch(() => undefined); }, passThroughOnException() {} };
type Env = ReturnType<typeof testEnv>;
const call = (env: Env, path: string, init: RequestInit = {}) =>
  (worker as { fetch: (r: Request, e: unknown, c: unknown) => Promise<Response> }).fetch(new Request(`https://rt.test${path}`, init), env, exec);
const raw = (env: Env) => (env.DB as unknown as { raw: { exec: (sql: string) => void; prepare: (sql: string) => { all: (...a: unknown[]) => unknown[] } } }).raw;
const ownerEnv = (extra: Record<string, unknown> = {}) => testEnv({ ENVIRONMENT: 'dev', DEV_USER_EMAIL: 'owner@example.com', ...extra } as never);
const json = (body: unknown, headers: Record<string, string> = {}): RequestInit =>
  ({ method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });

// A syntactically valid age X25519 recipient (bech32 alphabet, 58 chars after "age1").
const recipient = (seed: string) => `age1${seed.repeat(58).slice(0, 58)}`;

async function newCode(env: Env): Promise<string> {
  const response = await call(env, '/api/devices/enrol-code', { method: 'POST' });
  expect(response.status).toBe(201);
  const made = await response.json() as { code: string; command: string };
  expect(made.command).toBe(`curl -fsSL https://rt.test/sync/bootstrap.sh | bash -s -- ${made.code}`);
  return made.code;
}

async function enrol(env: Env, code: string, seed = 'q', ip = '203.0.113.1') {
  const token = `tok-${seed}-${'x'.repeat(30)}`;
  const response = await call(env, '/api/sync/enrol', json({
    code, machine_id: `uuid-${seed}`, name: `Mac ${seed}`, hostname: `mac-${seed}.local`, arch: 'arm64', os_version: '26.1',
    age_recipient: recipient(seed), token_hash: await sha256Hex(token),
  }, { 'CF-Connecting-IP': ip }));
  const body = await response.json() as { device_id: string; status: string; fingerprint: string; code?: string };
  return { response, body, auth: { Authorization: `Bearer ${body.device_id}.${token}` } };
}

const approve = (env: Env, id: string) => call(env, `/api/devices/${id}/approve`, { method: 'POST' });

async function seal(env: Env, auth: Record<string, string>, base: number, recipients: string, bytes = new Uint8Array([1, 2, 3])) {
  const sha = [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))].map((b) => b.toString(16).padStart(2, '0')).join('');
  return call(env, `/api/sync/vault?base=${base}`, {
    method: 'PUT', body: bytes,
    headers: { ...auth, 'X-Sha256': sha, 'X-Recipients': recipients, 'Content-Length': String(bytes.byteLength) },
  });
}

describe('machine sync enrol', () => {
  it('refuses a bad, used or expired code and enrols with a good one as pending', async () => {
    const env = ownerEnv();
    expect((await enrol(env, 'WRONG-CODE1')).response.status).toBe(401);

    const code = await newCode(env);
    const first = await enrol(env, code.toLowerCase());
    expect(first.response.status).toBe(201);
    expect(first.body).toMatchObject({ status: 'pending', fingerprint: await fingerprintOf(recipient('q')) });
    expect(first.body.fingerprint).toMatch(/^[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}$/);
    const reused = await enrol(env, code, 'p');
    expect(reused.response.status).toBe(401);
    expect(reused.body.code).toBe('BAD_CODE');

    const late = await newCode(env);
    raw(env).exec(`UPDATE sync_enrol_codes SET expires_at = '2020-01-01T00:00:00.000Z' WHERE used_at IS NULL`);
    expect((await enrol(env, late, 'z')).response.status).toBe(401);

    const invalidBody = await call(env, '/api/sync/enrol', json({ code: await newCode(env), age_recipient: 'ssh-ed25519 AAAA' }));
    expect(invalidBody.status).toBe(400);
  });

  it('limits enrol attempts to five per hour per IP', async () => {
    const env = ownerEnv();
    for (let i = 0; i < 5; i++) expect((await enrol(env, 'NOPE-NOPE1', 'q', '198.51.100.7')).response.status).toBe(401);
    const code = await newCode(env);
    expect((await enrol(env, code, 'q', '198.51.100.7')).response.status).toBe(429);
    expect((await enrol(env, code, 'q', '198.51.100.8')).response.status).toBe(201);
  });
});

describe('machine sync doors', () => {
  it('keeps a pending device out of the vault until the owner approves it, and revoking ends its access', async () => {
    const env = ownerEnv();
    const device = await enrol(env, await newCode(env));
    const state = await call(env, '/api/sync/state', { headers: device.auth });
    expect(state.status).toBe(200);
    expect(await state.json()).toMatchObject({ device: { status: 'pending' }, latest: null, recipients: [] });
    expect((await call(env, '/api/sync/vault/1', { headers: device.auth })).status).toBe(403);
    expect((await seal(env, device.auth, 0, device.body.device_id)).status).toBe(403);
    expect((await call(env, '/api/sync/state', { headers: { Authorization: `Bearer ${device.body.device_id}.wrong-token-000000000` } })).status).toBe(401);

    expect((await approve(env, device.body.device_id)).status).toBe(200);
    const sealed = await seal(env, device.auth, 0, device.body.device_id);
    expect(sealed.status).toBe(200);
    expect(await sealed.json()).toEqual({ version: 1 });
    const fetched = await call(env, '/api/sync/vault/1', { headers: device.auth });
    expect(fetched.status).toBe(200);
    expect(new Uint8Array(await fetched.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3]));

    expect((await call(env, `/api/devices/${device.body.device_id}/revoke`, { method: 'POST' })).status).toBe(200);
    expect((await call(env, '/api/sync/state', { headers: device.auth })).status).toBe(401);
    expect((await call(env, '/api/sync/vault/1', { headers: device.auth })).status).toBe(401);
  });

  it('expires a pending device after 24 hours', async () => {
    const env = ownerEnv();
    const device = await enrol(env, await newCode(env));
    raw(env).exec(`UPDATE sync_devices SET created_at = '2020-01-01T00:00:00.000Z'`);
    expect((await call(env, '/api/sync/state', { headers: device.auth })).status).toBe(401);
    expect((await approve(env, device.body.device_id)).status).toBe(409);
    const list = await (await call(env, '/api/devices')).json() as { devices: { status: string }[] };
    expect(list.devices[0]!.status).toBe('expired');
  });

  it('answers 409 STALE_BASE and RECIPIENTS_STALE, re-keys after approve, and keeps ten versions', async () => {
    const env = ownerEnv();
    const a = await enrol(env, await newCode(env), 'q');
    await approve(env, a.body.device_id);
    const recovery = await call(env, '/api/sync/recovery', json({ age_recipient: recipient('r') }, a.auth));
    expect(recovery.status).toBe(200);
    expect((await call(env, '/api/sync/recovery', json({ age_recipient: recipient('s') }, a.auth))).status).toBe(409);

    const stale = await seal(env, a.auth, 0, a.body.device_id);
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({ code: 'RECIPIENTS_STALE', expected: [a.body.device_id, 'recovery'].sort() });
    expect((await seal(env, a.auth, 0, `${a.body.device_id},recovery`)).status).toBe(200);
    const behind = await seal(env, a.auth, 0, `recovery,${a.body.device_id}`);
    expect(behind.status).toBe(409);
    expect(await behind.json()).toMatchObject({ code: 'STALE_BASE', latest: 1 });

    const b = await enrol(env, await newCode(env), 'p');
    await approve(env, b.body.device_id);
    const state = await (await call(env, '/api/sync/state', { headers: a.auth })).json() as { rekey_needed: boolean; recipients: unknown[]; recovery_recipient: string };
    expect(state).toMatchObject({ rekey_needed: true, recovery_recipient: recipient('r') });
    expect(state.recipients).toHaveLength(2);
    expect((await seal(env, a.auth, 1, `${a.body.device_id},recovery`)).status).toBe(409);
    const all = `${a.body.device_id},${b.body.device_id},recovery`;
    expect((await seal(env, b.auth, 1, all)).status).toBe(200);
    expect((await (await call(env, '/api/sync/state', { headers: b.auth })).json() as { rekey_needed: boolean }).rekey_needed).toBe(false);

    for (let base = 2; base < 12; base++) expect((await seal(env, a.auth, base, all)).status).toBe(200);
    const kept = raw(env).prepare('SELECT version FROM sync_vault ORDER BY version').all() as { version: number }[];
    expect(kept.map((r) => r.version)).toEqual([3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
    const store = (env.FILES as unknown as { store: Map<string, unknown> }).store;
    expect(store.has('sync/vault/2.age')).toBe(false);
    expect(store.has('sync/vault/12.age')).toBe(true);
    expect((await call(env, '/api/sync/vault/2', { headers: a.auth })).status).toBe(404);

    const tooBig = await call(env, '/api/sync/vault?base=12', {
      method: 'PUT', body: new Uint8Array([1]),
      headers: { ...a.auth, 'X-Sha256': 'a'.repeat(64), 'X-Recipients': all, 'Content-Length': String(96 * 1024 * 1024) },
    });
    expect(tooBig.status).toBe(413);
  });

  it('writes an audit row for every call', async () => {
    const env = ownerEnv();
    const device = await enrol(env, await newCode(env));
    await call(env, '/api/sync/state', { headers: device.auth });
    await approve(env, device.body.device_id);
    await seal(env, device.auth, 0, device.body.device_id);
    await call(env, '/api/sync/vault/1', { headers: device.auth });
    const rows = raw(env).prepare('SELECT device_id, action, version FROM sync_audit ORDER BY id').all() as { device_id: string | null; action: string; version: number | null }[];
    expect(rows.map((r) => r.action)).toEqual(['enrol_code', 'enrol', 'state', 'approve', 'seal', 'fetch']);
    expect(rows.find((r) => r.action === 'fetch')).toMatchObject({ device_id: device.body.device_id, version: 1 });
  });
});

describe('machine sync owner doors', () => {
  it('lets only the owner list, create codes, approve, revoke and clear the recovery key', async () => {
    const env = ownerEnv();
    await call(env, '/api/admin/users', {
      method: 'PUT', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'p@acme.example', name: 'Partner', org: 'acme', role: 'partner', active: true }),
    });
    const device = await enrol(env, await newCode(env));
    const asPartner = { 'X-Dev-User': 'p@acme.example' };
    expect((await call(env, '/api/devices', { headers: asPartner })).status).toBe(403);
    expect((await call(env, '/api/devices/enrol-code', { method: 'POST', headers: asPartner })).status).toBe(403);
    expect((await call(env, `/api/devices/${device.body.device_id}/approve`, { method: 'POST', headers: asPartner })).status).toBe(403);
    expect((await call(env, `/api/devices/${device.body.device_id}/revoke`, { method: 'POST', headers: asPartner })).status).toBe(403);
    expect((await call(env, '/api/devices/recovery', { method: 'DELETE', headers: asPartner })).status).toBe(403);
    // A device bearer is not a person: the owner doors refuse it.
    expect((await call(env, '/api/devices', { headers: { ...device.auth, 'X-Dev-User': 'nobody@example.com' } })).status).toBe(403);

    const list = await (await call(env, '/api/devices')).json() as { devices: { id: string; status: string; fingerprint: string }[] };
    expect(list.devices).toMatchObject([{ id: device.body.device_id, status: 'pending', fingerprint: device.body.fingerprint }]);
    expect(JSON.stringify(list)).not.toContain('token_hash');
    expect((await call(env, `/api/devices/${device.body.device_id}/reject`, { method: 'POST' })).status).toBe(200);
    expect((await call(env, '/api/sync/state', { headers: device.auth })).status).toBe(401);
    expect((await call(env, '/api/devices/recovery', { method: 'DELETE' })).status).toBe(200);
  });
});

describe('machine sync public files', () => {
  it('serves bootstrap files from R2 and 404s when missing or unknown', async () => {
    const env = testEnv();
    expect((await call(env, '/sync/bootstrap.sh')).status).toBe(404);
    await env.FILES.put('sync/public/bootstrap.sh', new TextEncoder().encode('#!/bin/bash\necho hi\n').buffer as ArrayBuffer);
    const served = await call(env, '/sync/bootstrap.sh');
    expect(served.status).toBe(200);
    expect(await served.text()).toContain('echo hi');
    expect((await call(env, '/sync/secrets.env')).status).toBe(404);
  });
});
