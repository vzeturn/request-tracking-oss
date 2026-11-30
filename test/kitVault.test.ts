import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '../src/env';
import { cloudKitLog, cloudSecrets, kitForSession, mergeKitSecrets, openKit, setCloudKit } from '../src/services/cloudPass';
import { importKitsToVault, kitDigest, resetVaultTokenCache, stripD1Kits } from '../src/services/kitVault';
import { createRequest } from '../src/services/requests';
import { VaultClient, VaultError } from '../src/services/vaultClient';
import { AGENT, FEATURE, PARTNER, ctxOf, testEnv } from './d1';

// RT-0653: project kits read from dl-vault (hub-ai, read only) with D1 as fallback, and a one-time import of the D1 kits.

const VAULT_KEY = btoa(String.fromCharCode(...new Uint8Array(32).map((_, i) => i + 1)));
const ADDR = 'https://vault.test';
const HUB = { role: 'hub-role', secret: 'hub-secret-XYZ' };
const IMP = { role: 'imp-role', secret: 'imp-secret-ABC' };
const WRITER = { role: 'writer-role', secret: 'writer-secret-QRS' };
const CLOUD: typeof AGENT = { ...AGENT, id: 'agent:cloud', name: 'AI (cloud)' };

interface FakeVault {
  store: Map<string, Record<string, string>>;
  logins: string[];
  down: boolean;
  calls: string[];
  /** Revokes every token issued so far (a 403 on the next use). */
  revokeAll: () => void;
  /** Forced HTTP status for kit reads / writes / metadata deletes (slice 2 failure cases). */
  readStatus: number | null;
  writeStatus: number | null;
  deleteStatus: number | null;
  /** Stores something other than what was written (the read-back must catch it). */
  corruptWrites: boolean;
  /** Called on each accepted write / read, to observe or change D1 at that moment. */
  onWrite: (() => void) | null;
  onRead: (() => void) | null;
}

/**
 * A fake OpenBao: AppRole login for hub-ai (read projects/*), importer (single-use secret id, write projects/*) and
 * hub-kit-writer (write projects/*, delete metadata projects/*, no read).
 */
function fakeVault(): FakeVault & { fetch: typeof fetch } {
  const tokens = new Map<string, 'hub' | 'importer' | 'writer'>();
  const state: FakeVault = {
    store: new Map(), logins: [], down: false, calls: [], revokeAll: () => tokens.clear(),
    readStatus: null, writeStatus: null, deleteStatus: null, corruptWrites: false, onWrite: null, onRead: null,
  };
  let importerUsed = false;
  const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    state.calls.push(`${request.method} ${url.pathname}`);
    if (state.down) throw new TypeError('connection refused');
    if (url.pathname === '/v1/auth/approle/login') {
      const body = (await request.json()) as { role_id: string; secret_id: string };
      if (body.role_id === HUB.role && body.secret_id === HUB.secret) {
        state.logins.push('hub');
        tokens.set(`t-hub-${state.logins.length}`, 'hub');
        return Response.json({ auth: { client_token: `t-hub-${state.logins.length}`, lease_duration: 3600 } });
      }
      if (body.role_id === IMP.role && body.secret_id === IMP.secret && !importerUsed) {
        importerUsed = true;
        state.logins.push('importer');
        tokens.set('t-imp', 'importer');
        return Response.json({ auth: { client_token: 't-imp', lease_duration: 3600 } });
      }
      if (body.role_id === WRITER.role && body.secret_id === WRITER.secret) {
        state.logins.push('writer');
        tokens.set(`t-w-${state.logins.length}`, 'writer');
        return Response.json({ auth: { client_token: `t-w-${state.logins.length}`, lease_duration: 3600 } });
      }
      return new Response('{"errors":["invalid secret id"]}', { status: 400 });
    }
    const role = tokens.get(request.headers.get('x-vault-token') ?? '');
    const denied = new Response('{"errors":["permission denied"]}', { status: 403 });
    if (request.method === 'DELETE') {
      const path = url.pathname.replace(/^\/v1\/kv\/metadata\//, '');
      if (role !== 'writer' || !path.startsWith('projects/')) return denied;
      if (state.deleteStatus) return new Response('{"errors":[]}', { status: state.deleteStatus });
      return state.store.delete(path) ? new Response(null, { status: 204 }) : new Response('{"errors":[]}', { status: 404 });
    }
    const path = url.pathname.replace(/^\/v1\/kv\/data\//, '');
    const project = path.startsWith('projects/');
    if (request.method === 'GET') {
      if (role !== 'hub' || !project) return denied;
      if (state.readStatus) return new Response('{"errors":[]}', { status: state.readStatus });
      state.onRead?.();
      const data = state.store.get(path);
      return data ? Response.json({ data: { data } }) : new Response('{"errors":[]}', { status: 404 });
    }
    if ((role !== 'importer' && role !== 'writer') || !project) return denied;
    if (role === 'writer' && state.writeStatus) return new Response('{"errors":[]}', { status: state.writeStatus });
    state.onWrite?.();
    const { data } = (await request.json()) as { data: Record<string, string> };
    state.store.set(path, state.corruptWrites ? { ...data, EXTRA: 'x' } : data);
    return Response.json({ data: { version: 1 } });
  }) as typeof fetch;
  return Object.assign(state, { fetch: fetchFn });
}

const vaultEnv = (extra: Partial<Env> = {}): Env => testEnv({
  OPS_VAULT_KEY: VAULT_KEY, VAULT_ADDR: ADDR, VAULT_HUB_AI_ROLE_ID: HUB.role, VAULT_HUB_AI_SECRET_ID: HUB.secret, ...extra,
} as never);

function addRtProject(env: Env): void {
  (env.DB as unknown as { raw: { exec: (sql: string) => void } }).raw.exec(
    `INSERT INTO projects (id, name, org, description, repo_path, cost_project_id, active, sort, created_at)
     VALUES ('request-tracking', 'Request Tracking', 'sr', '', '', NULL, 1, 2, '2026-11-01T00:00:00.000Z')`,
  );
}

const PDA_KIT = { FLY_API_TOKEN: 'fly-value-1', GH_TOKEN: 'gh-value-2', OPS_PAD_ORDER_CF_ACCESS_CLIENT_SECRET: 'hub-only-3' };

beforeEach(() => resetVaultTokenCache());
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('VaultClient', () => {
  it('logs in, reads (404 = null), writes, and reports a refusal by status without the token', async () => {
    const vault = fakeVault();
    const client = new VaultClient(`${ADDR}/`, vault.fetch);
    const hub = await client.login(HUB.role, HUB.secret);
    expect(hub.ttlMs).toBe(3_600_000);
    expect(await client.read(hub.token, 'projects/x/kit')).toBeNull();
    const denied = await client.read(hub.token, 'admin/probe').catch((e: unknown) => e as VaultError);
    expect(denied).toBeInstanceOf(VaultError);
    expect((denied as VaultError).status).toBe(403);
    expect(String(denied)).not.toContain(hub.token);
    const imp = await client.login(IMP.role, IMP.secret);
    expect(await client.write(imp.token, 'projects/x/kit', { A: '1' })).toBe(1);
    expect(await client.read(hub.token, 'projects/x/kit')).toEqual({ A: '1' });
    await expect(client.write(imp.token, '../sys/x', {})).rejects.toThrow(/bad kv path/);
    await expect(client.login(IMP.role, IMP.secret)).rejects.toMatchObject({ status: 400 });
  });
});

describe('importKitsToVault', () => {
  it('copies every D1 kit with one importer login, matches digests, and probes kv/admin as 403', async () => {
    const env = vaultEnv();
    addRtProject(env);
    const agent = ctxOf(env, AGENT);
    await setCloudKit(agent, 'pad-order', PDA_KIT);
    await setCloudKit(agent, 'request-tracking', { VAULT_KIT_IMPORTER_ROLE_ID: IMP.role, VAULT_KIT_IMPORTER_SECRET_ID: IMP.secret });
    const vault = fakeVault();
    const report = await importKitsToVault(ctxOf(env, CLOUD), vault.fetch);
    expect(report.failed).toEqual([]);
    expect(report.imported.map((r) => [r.project_id, r.names, r.match])).toEqual([['pad-order', 3, true], ['request-tracking', 2, true]]);
    expect(report.imported[0]!.sha256).toBe(await kitDigest(PDA_KIT));
    expect(report.admin_probe).toEqual({ read: 403, write: 403 });
    expect(vault.logins.filter((l) => l === 'importer')).toHaveLength(1);
    expect(vault.store.get('projects/pad-order/kit')).toEqual(PDA_KIT);
    // The report carries no value.
    const text = JSON.stringify(report);
    for (const value of [...Object.values(PDA_KIT), IMP.secret]) expect(text).not.toContain(value);
  });

  it('is refused for a partner and when Vault is not configured', async () => {
    await expect(importKitsToVault(ctxOf(vaultEnv(), PARTNER), fakeVault().fetch)).rejects.toThrow(/owner, the iMac or a cloud session/);
    await expect(importKitsToVault(ctxOf(testEnv({ OPS_VAULT_KEY: VAULT_KEY } as never), AGENT), fakeVault().fetch)).rejects.toThrow(/not configured/);
  });
});

describe('cloud_secrets reads the kit from Vault', () => {
  async function setup(env: Env) {
    await setCloudKit(ctxOf(env, AGENT), 'pad-order', PDA_KIT);
    const request = await createRequest(ctxOf(env, PARTNER), { ...FEATURE, project_id: 'pad-order' });
    return request.id as number;
  }
  const sourceOf = (log: ReturnType<typeof vi.spyOn>): string => {
    const line = log.mock.calls.map((c) => String(c[0])).find((l) => l.includes('cloud_kit_read'))!;
    return (JSON.parse(line) as { source: string }).source;
  };

  it('without Vault configured reads D1, as before', async () => {
    const env = testEnv({ OPS_VAULT_KEY: VAULT_KEY } as never);
    const id = await setup(env);
    const log = vi.spyOn(console, 'log');
    const { secrets } = await cloudSecrets(env, id);
    expect(secrets).toEqual({ FLY_API_TOKEN: 'fly-value-1', GH_TOKEN: 'gh-value-2' });
    expect(sourceOf(log)).toBe('d1');
  });

  it('serves the Vault copy when it matches D1, hub-only names still filtered, and caches the hub-ai token', async () => {
    const env = vaultEnv();
    const id = await setup(env);
    const vault = fakeVault();
    vault.store.set('projects/pad-order/kit', { ...PDA_KIT });
    vi.stubGlobal('fetch', vault.fetch);
    const log = vi.spyOn(console, 'log');
    expect((await cloudSecrets(env, id)).secrets).toEqual({ FLY_API_TOKEN: 'fly-value-1', GH_TOKEN: 'gh-value-2' });
    expect(sourceOf(log)).toBe('vault');
    await cloudSecrets(env, id);
    expect(vault.logins).toEqual(['hub']);
  });

  it('an emptied (revoked) D1 kit is not served from an old Vault copy', async () => {
    const env = vaultEnv();
    const id = await setup(env);
    const vault = fakeVault();
    vault.store.set('projects/pad-order/kit', { ...PDA_KIT });
    vi.stubGlobal('fetch', vault.fetch);
    await setCloudKit(ctxOf(env, AGENT), 'pad-order', {});
    const log = vi.spyOn(console, 'log');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect((await cloudSecrets(env, id)).secrets).toEqual({});
    expect(warn.mock.calls.flat().join(' ')).toContain('kit_vault_orphan');
    expect(log.mock.calls.flat().join(' ')).not.toContain('fly-value-1');
  });

  it('logs in again once when the cached hub-ai token is refused', async () => {
    const env = vaultEnv();
    const id = await setup(env);
    const vault = fakeVault();
    vault.store.set('projects/pad-order/kit', { ...PDA_KIT });
    vi.stubGlobal('fetch', vault.fetch);
    await cloudSecrets(env, id);
    vault.revokeAll();
    const log = vi.spyOn(console, 'log');
    expect((await cloudSecrets(env, id)).secrets.GH_TOKEN).toBe('gh-value-2');
    expect(sourceOf(log)).toBe('vault');
    expect(vault.logins).toEqual(['hub', 'hub']);
  });

  it('a kit changed in D1 after the import wins (drift), and a Vault outage or a missing copy falls back to D1', async () => {
    const env = vaultEnv();
    const id = await setup(env);
    const vault = fakeVault();
    vault.store.set('projects/pad-order/kit', { ...PDA_KIT, FLY_API_TOKEN: 'old-value' });
    vi.stubGlobal('fetch', vault.fetch);
    const log = vi.spyOn(console, 'log');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect((await cloudSecrets(env, id)).secrets.FLY_API_TOKEN).toBe('fly-value-1');
    expect(sourceOf(log)).toBe('d1_vault_drift');
    expect(warn.mock.calls.flat().join(' ')).toContain('kit_vault_drift');

    log.mockClear();
    vault.store.delete('projects/pad-order/kit');
    expect((await cloudSecrets(env, id)).secrets.FLY_API_TOKEN).toBe('fly-value-1');
    expect(sourceOf(log)).toBe('d1_vault_missing');

    log.mockClear();
    vault.down = true;
    resetVaultTokenCache();
    expect((await cloudSecrets(env, id)).secrets.FLY_API_TOKEN).toBe('fly-value-1');
    expect(sourceOf(log)).toBe('d1_vault_error');
    // The next read within the cooldown does not wait on Vault again.
    log.mockClear();
    const before = vault.calls.length;
    vault.down = false;
    expect((await cloudSecrets(env, id)).secrets.FLY_API_TOKEN).toBe('fly-value-1');
    expect(sourceOf(log)).toBe('d1_vault_cooldown');
    expect(vault.calls.length).toBe(before);
    const logged = [...warn.mock.calls.flat(), ...log.mock.calls.flat()].join(' ');
    for (const value of [...Object.values(PDA_KIT), HUB.secret]) expect(logged).not.toContain(value);
  });
});

// ---- Slice 2: Vault is the write side (hub-kit-writer), D1 keeps the index (names + kit_sha256) ----

const writerEnv = (extra: Partial<Env> = {}): Env => vaultEnv({ VAULT_KIT_WRITER_ROLE_ID: WRITER.role, VAULT_KIT_WRITER_SECRET_ID: WRITER.secret, ...extra });

type Row = { cipher: string; names: string; kit_sha256: string | null } | null;
const kitRow = (env: Env, projectId = 'pad-order'): Promise<Row> =>
  env.DB.prepare('SELECT cipher, names, kit_sha256 FROM cloud_kits WHERE project_id = ?').bind(projectId).first<NonNullable<Row>>();

function addProject(env: Env, id: string): void {
  (env.DB as unknown as { raw: { exec: (sql: string) => void } }).raw.exec(
    `INSERT INTO projects (id, name, org, description, repo_path, cost_project_id, active, sort, created_at)
     VALUES ('${id}', '${id}', 'sr', '', '', NULL, 1, 50, '2026-11-01T00:00:00.000Z')`,
  );
}

/** A writer-configured hub with pad-order's kit written through Vault (cipher '' in D1). */
async function vaultHeldSetup() {
  const env = writerEnv();
  const vault = fakeVault();
  vi.stubGlobal('fetch', vault.fetch);
  await setCloudKit(ctxOf(env, AGENT), 'pad-order', PDA_KIT);
  return { env, vault };
}

describe('Vault-held kits are read from Vault only (A)', () => {
  it('openKit and kitForSession return the Vault kit when its digest matches the D1 index', async () => {
    const { env } = await vaultHeldSetup();
    expect(await kitRow(env)).toMatchObject({ cipher: '', kit_sha256: await kitDigest(PDA_KIT) });
    expect(await openKit(env, 'pad-order')).toEqual(PDA_KIT);
    expect(await kitForSession(env, 'pad-order')).toEqual({ kit: PDA_KIT, source: 'vault' });
  });

  it('a digest mismatch or a missing copy is a 503 KIT_UNAVAILABLE, never an empty kit', async () => {
    const { env, vault } = await vaultHeldSetup();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vault.store.set('projects/pad-order/kit', { ...PDA_KIT, FLY_API_TOKEN: 'stale-value' });
    await expect(openKit(env, 'pad-order')).rejects.toMatchObject({ status: 503, code: 'KIT_UNAVAILABLE' });
    await expect(kitForSession(env, 'pad-order')).rejects.toMatchObject({ status: 503, code: 'KIT_UNAVAILABLE' });
    vault.store.delete('projects/pad-order/kit');
    await expect(openKit(env, 'pad-order')).rejects.toMatchObject({ status: 503, code: 'KIT_UNAVAILABLE' });
    await expect(kitForSession(env, 'pad-order')).rejects.toThrow(/pad-order.*missing in Vault/);
    expect(warn.mock.calls.flat().join(' ')).toContain('kit_vault_unavailable');
    expect(warn.mock.calls.flat().join(' ')).not.toContain('stale-value');
  });

  it('a Vault 5xx or network failure is a 503, and reads during the cooldown fail at once without calling Vault', async () => {
    const { env, vault } = await vaultHeldSetup();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vault.readStatus = 500;
    await expect(kitForSession(env, 'pad-order')).rejects.toMatchObject({ status: 503, code: 'KIT_UNAVAILABLE' });
    const before = vault.calls.length;
    vault.readStatus = null;
    await expect(openKit(env, 'pad-order')).rejects.toThrow(/cooling down/);
    expect(vault.calls.length).toBe(before);
    resetVaultTokenCache();
    vault.down = true;
    await expect(openKit(env, 'pad-order')).rejects.toMatchObject({ status: 503, code: 'KIT_UNAVAILABLE' });
  });

  it('a Vault-held kit with Vault not configured is a 503, and cloud_secrets passes the 503 on', async () => {
    const { env } = await vaultHeldSetup();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const bare = { ...env, VAULT_ADDR: undefined } as Env;
    await expect(openKit(bare, 'pad-order')).rejects.toThrow(/not configured/);
    await expect(kitForSession(bare, 'pad-order')).rejects.toMatchObject({ status: 503, code: 'KIT_UNAVAILABLE' });
    const request = await createRequest(ctxOf(bare, PARTNER), { ...FEATURE, project_id: 'pad-order' });
    await expect(cloudSecrets(bare, request.id as number)).rejects.toMatchObject({ status: 503 });
  });
});

describe('kit changes go to Vault first (B)', () => {
  it('setCloudKit writes Vault before D1 and leaves cipher \'\' plus kit_sha256 in D1', async () => {
    const env = writerEnv();
    const vault = fakeVault();
    vi.stubGlobal('fetch', vault.fetch);
    const seenAtWrite: Row[] = [];
    vault.onWrite = () => { void kitRow(env).then((row) => seenAtWrite.push(row)); };
    const result = await setCloudKit(ctxOf(env, AGENT), 'pad-order', PDA_KIT);
    expect(result.names).toEqual(Object.keys(PDA_KIT).sort());
    expect(seenAtWrite).toEqual([null]);
    expect(vault.store.get('projects/pad-order/kit')).toEqual(PDA_KIT);
    const row = await kitRow(env);
    expect(row).toEqual({ cipher: '', names: JSON.stringify(Object.keys(PDA_KIT).sort()), kit_sha256: await kitDigest(PDA_KIT) });
  });

  it('merge through set_cloud_kit and mergeKitSecrets keep the Vault kit and the D1 index in step', async () => {
    const { env, vault } = await vaultHeldSetup();
    await setCloudKit(ctxOf(env, AGENT), 'pad-order', { NEW_KEY: 'new-value-4' }, Date.now(), true, ['GH_TOKEN']);
    await mergeKitSecrets(env, 'pad-order', { SUPPLIED: 'supplied-5' }, 'agent:hub');
    const expected = { FLY_API_TOKEN: 'fly-value-1', OPS_PAD_ORDER_CF_ACCESS_CLIENT_SECRET: 'hub-only-3', NEW_KEY: 'new-value-4', SUPPLIED: 'supplied-5' };
    expect(vault.store.get('projects/pad-order/kit')).toEqual(expected);
    expect((await kitRow(env))?.kit_sha256).toBe(await kitDigest(expected));
    expect(await openKit(env, 'pad-order')).toEqual(expected);
  });

  it('a refused Vault write or a read-back that differs throws and leaves D1 unchanged', async () => {
    const { env, vault } = await vaultHeldSetup();
    const before = await kitRow(env);
    vault.writeStatus = 500;
    await expect(setCloudKit(ctxOf(env, AGENT), 'pad-order', { FLY_API_TOKEN: 'rotated' }, Date.now(), true)).rejects.toMatchObject({ status: 500 });
    await expect(mergeKitSecrets(env, 'pad-order', { X_KEY: 'x' }, 'agent:hub')).rejects.toMatchObject({ status: 500 });
    expect(await kitRow(env)).toEqual(before);
    vault.writeStatus = null;
    vault.corruptWrites = true;
    await expect(setCloudKit(ctxOf(env, AGENT), 'pad-order', { FLY_API_TOKEN: 'rotated' }, Date.now(), true)).rejects.toThrow(/not confirmed/);
    expect(await kitRow(env)).toEqual(before);
    // A first kit whose write fails leaves no D1 row at all.
    vault.corruptWrites = false;
    vault.writeStatus = 503;
    await expect(setCloudKit(ctxOf(env, AGENT), 'site-backup', { A_KEY: 'a' })).rejects.toMatchObject({ status: 503 });
    expect(await kitRow(env, 'site-backup')).toBeNull();
  });
});

describe('revoking a Vault-held kit (C)', () => {
  it('deletes the D1 row, then every Vault version', async () => {
    const { env, vault } = await vaultHeldSetup();
    expect(await setCloudKit(ctxOf(env, AGENT), 'pad-order', {})).toEqual({ names: [], vault_deleted: true });
    expect(await kitRow(env)).toBeNull();
    expect(vault.calls).toContain('DELETE /v1/kv/metadata/projects/pad-order/kit');
    expect(vault.store.has('projects/pad-order/kit')).toBe(false);
    expect(await kitForSession(env, 'pad-order')).toEqual({ kit: null, source: 'none' });
  });

  it('a failed Vault delete still revokes: D1 row gone, vault_deleted false, logged, and no kit is served', async () => {
    const { env, vault } = await vaultHeldSetup();
    vault.deleteStatus = 500;
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(await setCloudKit(ctxOf(env, AGENT), 'pad-order', {})).toEqual({ names: [], vault_deleted: false });
    expect(await kitRow(env)).toBeNull();
    expect(JSON.parse(String(error.mock.calls[0]![0]))).toEqual({ event: 'kit_vault_delete_failed', project_id: 'pad-order', status: 500 });
    expect(vault.store.has('projects/pad-order/kit')).toBe(true);
    expect((await kitForSession(env, 'pad-order')).kit).toBeNull();
    expect(await openKit(env, 'pad-order')).toEqual({});
  });
});

describe('without the Vault writer (D)', () => {
  it('a Vault-held kit cannot be changed: set_cloud_kit and mergeKitSecrets answer 503', async () => {
    const { env, vault } = await vaultHeldSetup();
    const reader = { ...env, VAULT_KIT_WRITER_ROLE_ID: undefined } as Env;
    for (const secrets of [{ A_KEY: 'a' }, {}]) {
      await expect(setCloudKit(ctxOf(reader, AGENT), 'pad-order', secrets)).rejects.toMatchObject({ status: 503, code: 'KIT_UNAVAILABLE' });
    }
    await expect(mergeKitSecrets(reader, 'pad-order', { A_KEY: 'a' }, 'agent:hub')).rejects.toThrow(/no Vault writer/);
    expect(await kitRow(env)).toMatchObject({ cipher: '' });
    expect(vault.store.get('projects/pad-order/kit')).toEqual(PDA_KIT);
  });

  it('a D1-sealed kit is still sealed in D1, with kit_sha256 NULL', async () => {
    const env = vaultEnv();
    await setCloudKit(ctxOf(env, AGENT), 'pad-order', PDA_KIT);
    await mergeKitSecrets(env, 'pad-order', { B_KEY: 'b' }, 'agent:hub');
    const row = await kitRow(env);
    expect(row?.cipher).not.toBe('');
    expect(row?.kit_sha256).toBeNull();
    expect(await openKit(env, 'pad-order')).toEqual({ ...PDA_KIT, B_KEY: 'b' });
  });
});

describe('stripD1Kits (E)', () => {
  /** D1-sealed kits (no writer), Vault filled by hand: match, mismatch, missing, no kit, already Vault-held. */
  async function stripSetup() {
    const env = vaultEnv();
    for (const id of ['p-mismatch', 'p-missing', 'p-held']) addProject(env, id);
    const agent = ctxOf(env, AGENT);
    await setCloudKit(agent, 'pad-order', PDA_KIT);
    await setCloudKit(agent, 'p-mismatch', { M_KEY: 'mismatch-d1-6' });
    await setCloudKit(agent, 'p-missing', { G_KEY: 'missing-7' });
    await setCloudKit(agent, 'p-held', { H_KEY: 'held-8' });
    (env.DB as unknown as { raw: { exec: (sql: string) => void } }).raw.exec("UPDATE cloud_kits SET cipher = '', kit_sha256 = 'x' WHERE project_id = 'p-held'");
    const vault = fakeVault();
    vault.store.set('projects/pad-order/kit', { ...PDA_KIT });
    vault.store.set('projects/p-mismatch/kit', { M_KEY: 'mismatch-vault-9' });
    return { env, vault };
  }
  const IDS = ['pad-order', 'p-mismatch', 'p-missing', 'site-backup', 'p-held', 'pad-order'];

  it('strips only a kit whose Vault copy matches, skips the rest, logs project ids only and never a value', async () => {
    const { env, vault } = await stripSetup();
    const sealed = (await kitRow(env, 'p-mismatch'))!.cipher;
    const log = vi.spyOn(console, 'log');
    const report = await stripD1Kits(ctxOf(env, CLOUD), IDS, false, vault.fetch);
    expect(report).toEqual({
      stripped: [{ project_id: 'pad-order', names: Object.keys(PDA_KIT).sort(), sha256: await kitDigest(PDA_KIT) }],
      skipped: [
        { project_id: 'p-mismatch', reason: 'vault_mismatch' }, { project_id: 'p-missing', reason: 'vault_missing' },
        { project_id: 'site-backup', reason: 'no_kit' }, { project_id: 'p-held', reason: 'already_vault' },
      ],
      dry_run: false,
    });
    expect(await kitRow(env)).toMatchObject({ cipher: '', kit_sha256: await kitDigest(PDA_KIT) });
    expect((await kitRow(env, 'p-mismatch'))!.cipher).toBe(sealed);
    expect((await cloudKitLog(ctxOf(env, AGENT), 'pad-order')).log[0]).toMatchObject({ action: 'strip_d1', actor: 'agent:cloud' });
    const event = log.mock.calls.map((c) => String(c[0])).find((l) => l.includes('kit_d1_stripped'))!;
    expect(JSON.parse(event)).toMatchObject({ event: 'kit_d1_stripped', stripped: ['pad-order'] });
    const text = JSON.stringify(report) + log.mock.calls.flat().join(' ');
    for (const value of [...Object.values(PDA_KIT), 'mismatch-d1-6', 'mismatch-vault-9', 'missing-7', HUB.secret]) expect(text).not.toContain(value);
    // From now on the kit is served from Vault.
    vi.stubGlobal('fetch', vault.fetch);
    expect(await kitForSession(env, 'pad-order')).toEqual({ kit: PDA_KIT, source: 'vault' });
  });

  it('dry_run reports the same without changing D1', async () => {
    const { env, vault } = await stripSetup();
    const before = await kitRow(env);
    const report = await stripD1Kits(ctxOf(env, AGENT), IDS, true, vault.fetch);
    expect(report.dry_run).toBe(true);
    expect(report.stripped.map((r) => r.project_id)).toEqual(['pad-order']);
    expect(await kitRow(env)).toEqual(before);
    expect((await cloudKitLog(ctxOf(env, AGENT), 'pad-order')).log.map((e) => e.action)).not.toContain('strip_d1');
  });

  it('skips a kit changed while Vault was read (optimistic on the old cipher)', async () => {
    const { env, vault } = await stripSetup();
    vault.onRead = () => {
      vault.onRead = null;
      (env.DB as unknown as { raw: { exec: (sql: string) => void } }).raw.exec("UPDATE cloud_kits SET cipher = 'changed' WHERE project_id = 'pad-order'");
    };
    const report = await stripD1Kits(ctxOf(env, AGENT), ['pad-order'], false, vault.fetch);
    expect(report).toEqual({ stripped: [], skipped: [{ project_id: 'pad-order', reason: 'changed_concurrently' }], dry_run: false });
    expect((await kitRow(env))!.cipher).toBe('changed');
  });

  it('skips a project whose Vault read fails and goes on with the rest of the batch', async () => {
    const { env, vault } = await stripSetup();
    let reads = 0;
    vault.onRead = () => {
      reads += 1;
      if (reads === 1) throw new TypeError('connection reset'); // first project's read fails at the network
    };
    const report = await stripD1Kits(ctxOf(env, AGENT), ['p-mismatch', 'pad-order'], false, vault.fetch);
    expect(report.skipped).toEqual([{ project_id: 'p-mismatch', reason: 'vault_error' }]);
    expect(report.stripped.map((r) => r.project_id)).toEqual(['pad-order']);
    expect((await kitRow(env, 'p-mismatch'))!.cipher).not.toBe('');
  });

  it('is refused for a non-trusted actor, without Vault, and for a bad id list', async () => {
    const { env, vault } = await stripSetup();
    const hubAgent: typeof AGENT = { ...AGENT, id: 'agent:hub', name: 'Hub' };
    await expect(stripD1Kits(ctxOf(env, PARTNER), ['pad-order'], false, vault.fetch)).rejects.toThrow(/owner, the iMac or a cloud session/);
    await expect(stripD1Kits(ctxOf(env, hubAgent), ['pad-order'], false, vault.fetch)).rejects.toMatchObject({ status: 403 });
    await expect(stripD1Kits(ctxOf(testEnv({ OPS_VAULT_KEY: VAULT_KEY } as never), AGENT), ['pad-order'], false, vault.fetch)).rejects.toThrow(/not configured/);
    await expect(stripD1Kits(ctxOf(env, AGENT), [], false, vault.fetch)).rejects.toThrow(/1 to 50/);
    await expect(stripD1Kits(ctxOf(env, AGENT), Array.from({ length: 51 }, (_, i) => `p${i}`), false, vault.fetch)).rejects.toThrow(/1 to 50/);
    await expect(stripD1Kits(ctxOf(env, AGENT), ['nope'], false, vault.fetch)).rejects.toThrow(/Unknown project nope/);
    expect((await kitRow(env))!.cipher).not.toBe('');
  });
});

describe('import and the writer token (F, G)', () => {
  it('importKitsToVault skips kits already held in Vault', async () => {
    const env = vaultEnv();
    addRtProject(env);
    addProject(env, 'p-held');
    await setCloudKit(ctxOf(env, AGENT), 'request-tracking', { VAULT_KIT_IMPORTER_ROLE_ID: IMP.role, VAULT_KIT_IMPORTER_SECRET_ID: IMP.secret });
    await setCloudKit(ctxOf(env, AGENT), 'p-held', { H_KEY: 'held-8' });
    (env.DB as unknown as { raw: { exec: (sql: string) => void } }).raw.exec("UPDATE cloud_kits SET cipher = '', kit_sha256 = 'x' WHERE project_id = 'p-held'");
    const vault = fakeVault();
    const report = await importKitsToVault(ctxOf(env, CLOUD), vault.fetch);
    expect(report.skipped).toEqual([{ project_id: 'p-held', reason: 'already_vault' }]);
    expect(report.imported.map((r) => r.project_id)).toEqual(['request-tracking']);
    expect(vault.store.has('projects/p-held/kit')).toBe(false);
  });

  it('caches the writer token apart from hub-ai, and logs in again once when it is refused', async () => {
    const { env, vault } = await vaultHeldSetup();
    await setCloudKit(ctxOf(env, AGENT), 'pad-order', { A_KEY: 'a' }, Date.now(), true);
    expect(vault.logins.filter((l) => l === 'writer')).toHaveLength(1);
    expect(vault.logins.filter((l) => l === 'hub')).toHaveLength(1);
    vault.revokeAll();
    await setCloudKit(ctxOf(env, AGENT), 'pad-order', { B_KEY: 'b' }, Date.now(), true);
    expect(vault.logins.filter((l) => l === 'writer')).toHaveLength(2);
    expect(await openKit(env, 'pad-order')).toMatchObject({ A_KEY: 'a', B_KEY: 'b' });
    // A writer that stays refused is reported, after exactly one more login.
    vault.revokeAll();
    const realFetch = vault.fetch;
    vi.stubGlobal('fetch', (async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      if (request.method === 'POST' && new URL(request.url).pathname.startsWith('/v1/kv/data/')) return new Response('{}', { status: 403 });
      return realFetch(request);
    }) as typeof fetch);
    const writersBefore = vault.logins.filter((l) => l === 'writer').length;
    await expect(setCloudKit(ctxOf(env, AGENT), 'pad-order', { C_KEY: 'c' }, Date.now(), true)).rejects.toMatchObject({ status: 403 });
    expect(vault.logins.filter((l) => l === 'writer').length - writersBefore).toBe(1);
  });
});
