import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '../src/env';
import { openKit, setCloudKit } from '../src/services/cloudPass';
import { kitDigest, readVaultKit, resetVaultTokenCache, vaultCoolingDown } from '../src/services/kitVault';
import { sealToken } from '../src/services/opsVault';
import { VaultError } from '../src/services/vaultClient';
import {
  LEASE_MS, checkVaultSecretIds, parseRotationRole, runVaultRotation, secretIdFor, vaultRotationStatus,
} from '../src/services/vaultRotation';
import { AGENT, PARTNER, ctxOf, testEnv } from './d1';

// RT-0668: the hub rotates the secret ids of its own Vault AppRoles (hub-ai, hub-kit-writer, hub-admin) before they expire.

const VAULT_KEY = btoa(String.fromCharCode(...new Uint8Array(32).map((_, i) => i + 7)));
const ADDR = 'https://vault.test';
const DAY = 86_400_000;
const NOW = Date.parse('2026-11-22T03:00:00.000Z');
const ROLE_IDS: Record<string, string> = { 'hub-ai': 'role-hub-ai', 'hub-kit-writer': 'role-writer', 'hub-admin': 'role-admin' };
const TTL_DAYS: Record<string, number> = { 'hub-ai': 90, 'hub-kit-writer': 0, 'hub-admin': 365 };
const OLD = { hubAi: 'sid-env-hub-ai-OLD-1111', writer: 'sid-env-writer-OLD-2222', admin: 'sid-kit-admin-OLD-3333' };
const ZERO_TIME = '0001-01-01T00:00:00Z';
const CLOUD: typeof AGENT = { ...AGENT, id: 'agent:cloud', name: 'AI (cloud)' };

interface Entry { role: string; accessor: string; expires: string; created: string; fresh: boolean }

/**
 * A fake OpenBao with AppRole login and secret-id management (create, lookup by id or accessor, destroy by accessor) for
 * the hub-admin token, token revoke-self, plus KV v2 for the request-tracking kit (hub-ai reads, hub-kit-writer writes).
 */
function fakeVault(now: number) {
  const secrets = new Map<string, Entry>();
  const tokens = new Map<string, string>();
  const state = {
    secrets, store: new Map<string, Record<string, string>>(), calls: [] as string[],
    logins: [] as Array<{ role: string; secretId: string }>, issuedTokens: [] as string[], createdIds: [] as string[],
    metadata: [] as Array<Record<string, string>>, failNewLogin: new Set<string>(), destroyStatus: null as number | null,
    /** Every token issued (with its role and whether a new id logged in) and every token revoked. */
    issued: [] as Array<{ token: string; role: string; fresh: boolean }>, revoked: [] as string[],
    /** Forced HTTP status for kit writes; a hook called when a secret id is created (to race the store). */
    kvWriteStatus: null as number | null, kvFailNext: 0, onCreate: null as ((role: string) => void) | null,
    seed(role: string, secretId: string, accessor: string, life: { expiresInDays: number | null; createdDaysAgo: number }): void {
      secrets.set(secretId, {
        role, accessor, fresh: false, created: new Date(now - life.createdDaysAgo * DAY).toISOString(),
        expires: life.expiresInDays === null ? ZERO_TIME : new Date(now + life.expiresInDays * DAY).toISOString(),
      });
    },
    has: (secretId: string): boolean => secrets.has(secretId),
    newIdOf: (role: string): string | undefined => [...secrets].find(([, e]) => e.role === role && e.fresh)?.[0],
  };
  const byAccessor = (role: string, accessor: string) => [...secrets].find(([, e]) => e.role === role && e.accessor === accessor);
  const info = (e: Entry) => Response.json({ data: { secret_id_accessor: e.accessor, expiration_time: e.expires, creation_time: e.created } });
  const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const path = new URL(request.url).pathname.replace(/^\/v1\//, '');
    const text = request.method === 'POST' ? await request.text() : '';
    const body = (text ? JSON.parse(text) : {}) as {
      role_id?: string; secret_id?: string; secret_id_accessor?: string; metadata?: string; data?: Record<string, string>;
    };
    const secretId = body.secret_id ?? '';
    const accessorOf = body.secret_id_accessor ?? '';
    if (path === 'auth/approle/login') {
      const role = Object.keys(ROLE_IDS).find((r) => ROLE_IDS[r] === body.role_id) ?? '?';
      const entry = secrets.get(secretId);
      if (!entry || entry.role !== role || (entry.fresh && state.failNewLogin.has(role))) {
        state.calls.push(`login-refused:${role}`);
        return new Response('{"errors":["invalid secret id"]}', { status: 400 });
      }
      const token = `tok-${role}-${state.issuedTokens.length + 1}`;
      state.issuedTokens.push(token);
      state.issued.push({ token, role, fresh: entry.fresh });
      tokens.set(token, role);
      state.logins.push({ role, secretId });
      state.calls.push(`login:${role}:${entry.fresh ? 'new' : 'old'}`);
      return Response.json({ auth: { client_token: token, lease_duration: 3600 } });
    }
    const role = tokens.get(request.headers.get('x-vault-token') ?? '');
    const denied = new Response('{"errors":["permission denied"]}', { status: 403 });
    if (path === 'auth/token/revoke-self') {
      if (!role) return denied;
      const token = request.headers.get('x-vault-token')!;
      tokens.delete(token);
      state.revoked.push(token);
      return new Response(null, { status: 204 });
    }
    const approle = /^auth\/approle\/role\/([a-z0-9-]+)\/(.+)$/.exec(path);
    if (approle) {
      const [, target, op] = approle as unknown as [string, string, string];
      state.calls.push(`${op}:${target}`);
      if (role !== 'hub-admin') return denied;
      if (op === 'secret-id') {
        const n = state.createdIds.length + 1;
        const issued = `sid-${target}-NEW-${n}-9999`;
        const ttl = TTL_DAYS[target]!;
        state.createdIds.push(issued);
        state.metadata.push(JSON.parse(body.metadata ?? '{}') as Record<string, string>);
        secrets.set(issued, {
          role: target, accessor: `new${n}acc-${target}`, fresh: true, created: new Date(now).toISOString(),
          expires: ttl ? new Date(now + ttl * DAY).toISOString() : ZERO_TIME,
        });
        state.onCreate?.(target);
        return Response.json({ data: { secret_id: issued, secret_id_accessor: `new${n}acc-${target}`, secret_id_ttl: ttl * 86_400 } });
      }
      if (op === 'secret-id/lookup') {
        const entry = secrets.get(secretId);
        return entry && entry.role === target ? info(entry) : new Response(null, { status: 204 });
      }
      if (op === 'secret-id-accessor/lookup') {
        const hit = byAccessor(target, accessorOf);
        return hit ? info(hit[1]) : new Response(null, { status: 204 });
      }
      if (op === 'secret-id-accessor/destroy') {
        state.calls.push(`destroyed:${target}:${accessorOf}`);
        if (state.destroyStatus) return new Response('{"errors":[]}', { status: state.destroyStatus });
        const hit = byAccessor(target, accessorOf);
        if (hit) secrets.delete(hit[0]);
        return new Response(null, { status: 204 });
      }
      return denied;
    }
    const kvPath = path.replace(/^kv\/data\//, '');
    if (request.method === 'GET') {
      if (role !== 'hub-ai') return denied;
      const data = state.store.get(kvPath);
      return data ? Response.json({ data: { data } }) : new Response('{"errors":[]}', { status: 404 });
    }
    if (role !== 'hub-kit-writer') return denied;
    if (state.kvWriteStatus) return new Response('{"errors":[]}', { status: state.kvWriteStatus });
    if (state.kvFailNext > 0) {
      state.kvFailNext -= 1;
      return new Response('{"errors":[]}', { status: 500 });
    }
    state.calls.push(`write:${kvPath}`);
    state.store.set(kvPath, body.data!);
    return Response.json({ data: { version: 1 } });
  }) as typeof fetch;
  return Object.assign(state, { fetch: fetchFn });
}

type Fake = ReturnType<typeof fakeVault>;

const vaultEnv = (extra: Partial<Env> = {}): Env => testEnv({
  OPS_VAULT_KEY: VAULT_KEY, VAULT_ADDR: ADDR, VAULT_HUB_AI_ROLE_ID: ROLE_IDS['hub-ai'], VAULT_HUB_AI_SECRET_ID: OLD.hubAi,
  VAULT_KIT_WRITER_ROLE_ID: ROLE_IDS['hub-kit-writer'], VAULT_KIT_WRITER_SECRET_ID: OLD.writer, ...extra,
} as never);

const raw = (env: Env) => (env.DB as unknown as { raw: { exec: (sql: string) => void; prepare: (sql: string) => { all: () => unknown[] } } }).raw;

/** Expiry in days per role (null = none) and age; hub-admin's ids go into the request-tracking kit (held in Vault). */
async function setup(life: Partial<Record<'hub-ai' | 'hub-kit-writer' | 'hub-admin', { expiresInDays: number | null; createdDaysAgo: number }>> = {}, adminCreds = true) {
  const env = vaultEnv();
  raw(env).exec(`INSERT INTO projects (id, name, org, description, repo_path, cost_project_id, active, sort, created_at)
    VALUES ('request-tracking', 'Request Tracking', 'sr', '', '', NULL, 1, 2, '2026-11-01T00:00:00.000Z')`);
  const vault = fakeVault(NOW);
  vault.seed('hub-ai', OLD.hubAi, 'oldacc-hub-ai', life['hub-ai'] ?? { expiresInDays: 80, createdDaysAgo: 10 });
  vault.seed('hub-kit-writer', OLD.writer, 'oldacc-writer', life['hub-kit-writer'] ?? { expiresInDays: null, createdDaysAgo: 10 });
  vault.seed('hub-admin', OLD.admin, 'oldacc-admin', life['hub-admin'] ?? { expiresInDays: 300, createdDaysAgo: 65 });
  vi.stubGlobal('fetch', vault.fetch);
  await setCloudKit(ctxOf(env, AGENT), 'request-tracking', adminCreds
    ? { VAULT_HUB_ADMIN_ROLE_ID: ROLE_IDS['hub-admin']!, VAULT_HUB_ADMIN_SECRET_ID: OLD.admin, OTHER_KEY: 'other-value-77' }
    : { OTHER_KEY: 'other-value-77' }, NOW);
  vault.calls.length = 0;
  return { env, vault };
}

/** Every console line written during the test, as one text. */
function captureConsole(): { text: () => string; lines: () => string[] } {
  const lines: string[] = [];
  for (const level of ['log', 'info', 'warn', 'error'] as const) {
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => { lines.push(args.map(String).join(' ')); });
  }
  return { text: () => lines.join('\n'), lines: () => lines };
}

const events = (lines: string[], event: string): Array<Record<string, unknown>> =>
  lines.filter((l) => l.includes(`"event":"${event}"`)).map((l) => JSON.parse(l) as Record<string, unknown>);

const secretIdRows = (env: Env) => raw(env).prepare('SELECT role, cipher, accessor, expires_at FROM vault_secret_ids ORDER BY role').all() as
  Array<{ role: string; cipher: string; accessor: string; expires_at: string | null }>;

/** No secret id or token, old or new, in any of the texts (E). */
function expectNoSecrets(vault: Fake, ...texts: string[]): void {
  const known = [...Object.values(OLD), ...vault.createdIds, ...vault.issuedTokens];
  expect(known.length).toBeGreaterThan(3);
  for (const text of texts) for (const value of known) expect(text).not.toContain(value);
}

beforeEach(() => resetVaultTokenCache());
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('runVaultRotation', () => {
  it('A: rotates an expiring hub-ai id (sealed in D1, old destroyed, next login uses it) and leaves the others alone', async () => {
    const { env, vault } = await setup({ 'hub-ai': { expiresInDays: 8, createdDaysAgo: 82 } });
    const out = captureConsole();
    const send = vi.fn(async () => undefined);
    const report = await runVaultRotation(env, NOW, vault.fetch, send);

    expect(report.failed).toEqual([]);
    expect(report.checked).toEqual([
      { role: 'hub-ai', days_left: 8, due: true, rotated: true, accessor_prefix: 'oldacc-h', new_accessor_prefix: 'new1acc-' },
      { role: 'hub-kit-writer', days_left: null, due: false, rotated: false, accessor_prefix: 'oldacc-w' },
      { role: 'hub-admin', days_left: 300, due: false, rotated: false, accessor_prefix: 'oldacc-a' },
    ]);
    const newId = vault.newIdOf('hub-ai')!;
    expect(vault.createdIds).toEqual([newId]);
    expect(vault.metadata).toEqual([{ by: 'rt-hub', reason: 'expiring' }]);
    const [row] = secretIdRows(env);
    expect(row).toMatchObject({ role: 'hub-ai', accessor: 'new1acc-hub-ai', expires_at: new Date(NOW + 90 * DAY).toISOString() });
    expect(row!.cipher).not.toBe(newId);
    expect(row!.cipher).not.toContain(newId);
    expect(await secretIdFor(env, 'hub-ai')).toEqual({ secretId: newId, source: 'd1:new1acc-hub-ai', accessor: 'new1acc-hub-ai' });
    // The recovery copy is in the request-tracking kit (Vault first), so D1 never holds the only copy.
    expect(vault.store.get('projects/request-tracking/kit')).toMatchObject({ VAULT_HUB_AI_SECRET_ID: newId, VAULT_HUB_ADMIN_SECRET_ID: OLD.admin });
    const log = raw(env).prepare("SELECT names, actor FROM cloud_kit_log WHERE project_id = 'request-tracking' ORDER BY id DESC LIMIT 1").all()[0];
    expect(log).toEqual({ names: '["VAULT_HUB_AI_SECRET_ID"]', actor: 'agent:hub-rotation' });
    // Verified, mirrored and stored before the old one was destroyed.
    const at = (call: string): number => vault.calls.indexOf(call);
    expect(at('login:hub-ai:new')).toBeGreaterThan(-1);
    expect(at('login:hub-ai:new')).toBeLessThan(at('write:projects/request-tracking/kit'));
    expect(at('write:projects/request-tracking/kit')).toBeLessThan(at('destroyed:hub-ai:oldacc-hub-ai'));
    expect(vault.has(OLD.hubAi)).toBe(false);
    expect(vault.has(OLD.writer) && vault.has(OLD.admin)).toBe(true);
    // The verify-login token and the hub-admin token are revoked; the lease is free again.
    const tokensOf = (role: string, fresh: boolean): string[] => vault.issued.filter((t) => t.role === role && t.fresh === fresh).map((t) => t.token);
    expect(tokensOf('hub-ai', true)).toHaveLength(1);
    expect(vault.revoked).toEqual(expect.arrayContaining([...tokensOf('hub-ai', true), ...tokensOf('hub-admin', false)]));
    expect(raw(env).prepare("SELECT key FROM settings WHERE key = 'vault_rotation_lease'").all()).toEqual([]);

    // The next hub-ai login (the cache was reset) uses the new id; the old one could no longer log in.
    vault.logins.length = 0;
    expect(await readVaultKit(env, 'request-tracking', vault.fetch, NOW)).toMatchObject({ OTHER_KEY: 'other-value-77' });
    expect(vault.logins).toEqual([{ role: 'hub-ai', secretId: newId }]);
    expect(send).not.toHaveBeenCalled();
    expectNoSecrets(vault, out.text(), JSON.stringify(report));
  });

  it('A: above the threshold nothing is created; a writer id without expiry older than 180 days is rotated', async () => {
    const quiet = await setup({ 'hub-ai': { expiresInDays: 31, createdDaysAgo: 59 } });
    captureConsole();
    const report = await runVaultRotation(quiet.env, NOW, quiet.vault.fetch);
    expect(report.checked.map((c) => [c.role, c.days_left, c.rotated])).toEqual([['hub-ai', 31, false], ['hub-kit-writer', null, false], ['hub-admin', 300, false]]);
    expect(quiet.vault.createdIds).toEqual([]);
    expect(quiet.vault.calls.filter((c) => c.startsWith('secret-id:') || c.startsWith('destroyed:'))).toEqual([]);
    expect(secretIdRows(quiet.env)).toEqual([]);

    vi.restoreAllMocks();
    resetVaultTokenCache();
    const old = await setup({ 'hub-kit-writer': { expiresInDays: null, createdDaysAgo: 181 } });
    captureConsole();
    const rotated = await runVaultRotation(old.env, NOW, old.vault.fetch);
    expect(rotated.checked.find((c) => c.role === 'hub-kit-writer')).toMatchObject({ due: true, rotated: true });
    expect(old.vault.metadata).toEqual([{ by: 'rt-hub', reason: 'max_age' }]);
    expect(secretIdRows(old.env)).toEqual([expect.objectContaining({ role: 'hub-kit-writer', expires_at: null })]);
    // The writer's next login (a kit write) uses the new id.
    old.vault.logins.length = 0;
    await setCloudKit(ctxOf(old.env, AGENT), 'pad-order', { FLY_API_TOKEN: 'fly-value-1' }, NOW);
    expect(old.vault.logins.filter((l) => l.role === 'hub-kit-writer')).toEqual([{ role: 'hub-kit-writer', secretId: old.vault.newIdOf('hub-kit-writer') }]);
  });

  it('B: a new id that cannot log in leaves D1 and the old id alone, is logged and alerted once a day, and does not throw', async () => {
    const { env, vault } = await setup({ 'hub-ai': { expiresInDays: 5, createdDaysAgo: 85 } });
    vault.failNewLogin.add('hub-ai');
    const out = captureConsole();
    const send = vi.fn(async (_message: unknown, _call: boolean) => undefined);
    const report = await runVaultRotation(env, NOW, vault.fetch, send);

    expect(report.failed).toEqual([{ role: 'hub-ai', step: 'verify_login' }]);
    expect(report.checked.find((c) => c.role === 'hub-ai')).toMatchObject({ due: true, rotated: false });
    expect(secretIdRows(env)).toEqual([]);
    expect(vault.has(OLD.hubAi)).toBe(true);
    expect(vault.calls).not.toContain('destroyed:hub-ai:oldacc-hub-ai');
    // The useless new id was destroyed instead, and nothing was mirrored.
    expect(vault.calls).toContain('destroyed:hub-ai:new1acc-hub-ai');
    expect(vault.calls).not.toContain('write:projects/request-tracking/kit');
    expect(events(out.lines(), 'vault_rotation_failed')).toEqual([{ event: 'vault_rotation_failed', role: 'hub-ai', step: 'verify_login', status: 400 }]);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]![1]).toBe(true);
    expect(String(send.mock.calls[0]![0])).toContain('hub-ai');
    // The rest of the pass went on.
    expect(report.checked.map((c) => c.role)).toEqual(['hub-ai', 'hub-kit-writer', 'hub-admin']);

    // Another failing pass the same day (e.g. a forced run) does not call the owner again.
    await checkVaultSecretIds(env, NOW + 3_600_000, { dryRun: false, fetcher: vault.fetch, send });
    expect(send).toHaveBeenCalledTimes(1);
    expectNoSecrets(vault, out.text(), JSON.stringify(report), JSON.stringify(send.mock.calls));
  });

  it('C: hub-admin writes its new id into the request-tracking kit through Vault first, then destroys the old one', async () => {
    const { env, vault } = await setup({ 'hub-admin': { expiresInDays: 8, createdDaysAgo: 357 } });
    const out = captureConsole();
    const report = await runVaultRotation(env, NOW, vault.fetch);

    expect(report.failed).toEqual([]);
    expect(report.checked.find((c) => c.role === 'hub-admin')).toMatchObject({ days_left: 8, rotated: true });
    const newId = vault.newIdOf('hub-admin')!;
    const kit = vault.store.get('projects/request-tracking/kit')!;
    expect(kit).toEqual({ VAULT_HUB_ADMIN_ROLE_ID: ROLE_IDS['hub-admin'], VAULT_HUB_ADMIN_SECRET_ID: newId, OTHER_KEY: 'other-value-77' });
    const index = raw(env).prepare("SELECT cipher, kit_sha256 FROM cloud_kits WHERE project_id = 'request-tracking'").all()[0] as { cipher: string; kit_sha256: string };
    expect(index).toEqual({ cipher: '', kit_sha256: await kitDigest(kit) });
    const log = raw(env).prepare("SELECT action, names, actor FROM cloud_kit_log WHERE project_id = 'request-tracking' ORDER BY id DESC LIMIT 1").all()[0];
    expect(log).toEqual({ action: 'merge', names: '["VAULT_HUB_ADMIN_SECRET_ID"]', actor: 'agent:hub-rotation' });
    const at = (call: string): number => vault.calls.indexOf(call);
    expect(at('login:hub-admin:new')).toBeGreaterThan(-1);
    expect(at('login:hub-admin:new')).toBeLessThan(at('write:projects/request-tracking/kit'));
    expect(at('write:projects/request-tracking/kit')).toBeLessThan(at('destroyed:hub-admin:oldacc-admin'));
    expect(vault.has(OLD.admin)).toBe(false);
    expect(secretIdRows(env)).toEqual([]);
    expectNoSecrets(vault, out.text(), JSON.stringify(report));
  });

  it('C: when the new hub-admin id cannot log in the kit keeps the old id and the old one is not destroyed', async () => {
    const { env, vault } = await setup({ 'hub-admin': { expiresInDays: 3, createdDaysAgo: 362 } });
    vault.failNewLogin.add('hub-admin');
    captureConsole();
    const report = await runVaultRotation(env, NOW, vault.fetch);
    expect(report.failed).toEqual([{ role: 'hub-admin', step: 'verify_login' }]);
    expect(vault.store.get('projects/request-tracking/kit')!.VAULT_HUB_ADMIN_SECRET_ID).toBe(OLD.admin);
    expect(vault.calls).not.toContain('write:projects/request-tracking/kit');
    expect(vault.has(OLD.admin)).toBe(true);
  });

  it('a failed destroy of the old id keeps the new one in use, warns and alerts', async () => {
    const { env, vault } = await setup({ 'hub-ai': { expiresInDays: 1, createdDaysAgo: 89 } });
    vault.destroyStatus = 503;
    const out = captureConsole();
    const send = vi.fn(async () => undefined);
    const report = await runVaultRotation(env, NOW, vault.fetch, send);
    expect(report.checked[0]).toMatchObject({ role: 'hub-ai', rotated: true });
    expect(report.failed).toEqual([{ role: 'hub-ai', step: 'destroy_old' }]);
    expect(secretIdRows(env)).toHaveLength(1);
    expect(events(out.lines(), 'vault_rotation_destroy_failed')).toEqual([
      { event: 'vault_rotation_destroy_failed', role: 'hub-ai', accessor_prefix: 'oldacc-h', status: 503 },
    ]);
    expect(send).toHaveBeenCalledTimes(1);
    // An alert of another kind for the same role the same day still reaches the owner (once).
    vault.failNewLogin.add('hub-ai');
    vault.destroyStatus = null;
    for (let i = 0; i < 2; i += 1) await checkVaultSecretIds(env, NOW, { dryRun: false, force: 'hub-ai', fetcher: vault.fetch, send });
    expect(send).toHaveBeenCalledTimes(2);
    expectNoSecrets(vault, out.text(), JSON.stringify(report), JSON.stringify(send.mock.calls));
  });

  it('H1: a failed mirror into the kit is a store failure: no D1 row, the new id destroyed, the old one kept', async () => {
    const { env, vault } = await setup({ 'hub-ai': { expiresInDays: 4, createdDaysAgo: 86 } });
    vault.kvWriteStatus = 500;
    const out = captureConsole();
    const report = await runVaultRotation(env, NOW, vault.fetch);
    expect(report.failed).toEqual([{ role: 'hub-ai', step: 'mirror' }]);
    expect(secretIdRows(env)).toEqual([]);
    expect(vault.has(OLD.hubAi)).toBe(true);
    expect(vault.calls).toContain('destroyed:hub-ai:new1acc-hub-ai');
    expect(vault.calls).not.toContain('destroyed:hub-ai:oldacc-hub-ai');
    expect(events(out.lines(), 'vault_rotation_failed')).toEqual([{ event: 'vault_rotation_failed', role: 'hub-ai', step: 'mirror', status: 500 }]);
    expectNoSecrets(vault, out.text(), JSON.stringify(report));
  });

  it('mirror not landed: the kit copy is put back to the id the hub still uses, the new id destroyed, the old one kept', async () => {
    const { env, vault } = await setup({ 'hub-ai': { expiresInDays: 4, createdDaysAgo: 86 } });
    vault.kvFailNext = 1; // the mirror's Vault write fails, the restore's goes through
    const out = captureConsole();
    const report = await runVaultRotation(env, NOW, vault.fetch);
    expect(report.failed).toEqual([{ role: 'hub-ai', step: 'mirror' }]);
    expect(vault.store.get('projects/request-tracking/kit')!.VAULT_HUB_AI_SECRET_ID).toBe(OLD.hubAi);
    expect(secretIdRows(env)).toEqual([]);
    expect(vault.calls).toContain('destroyed:hub-ai:new1acc-hub-ai');
    expect(vault.has(OLD.hubAi)).toBe(true);
    expectNoSecrets(vault, out.text(), JSON.stringify(report));
  });

  it('mirror landed although the merge failed after its Vault write (lagging D1 index or kit log): the rotation goes on', async () => {
    // The index lagging makes the served kit unreadable (sha256 differs), so the raw Vault copy is read back instead.
    for (const [breakage, fallbacks] of [
      ['CREATE TRIGGER block_kit_index BEFORE UPDATE ON cloud_kits BEGIN SELECT RAISE(ABORT, \'index down\'); END', 1],
      ['DROP TABLE cloud_kit_log', 0],
    ] as const) {
      resetVaultTokenCache();
      vi.restoreAllMocks();
      const { env, vault } = await setup({ 'hub-ai': { expiresInDays: 4, createdDaysAgo: 86 } });
      raw(env).exec(breakage);
      const out = captureConsole();
      const send = vi.fn(async (_message: unknown, _call: boolean) => undefined);
      const report = await runVaultRotation(env, NOW, vault.fetch, send);
      const newId = vault.newIdOf('hub-ai')!;
      expect(report.checked[0]).toMatchObject({ role: 'hub-ai', rotated: true });
      expect(report.failed).toEqual([{ role: 'hub-ai', step: 'mirror' }]);
      expect(vault.store.get('projects/request-tracking/kit')!.VAULT_HUB_AI_SECRET_ID).toBe(newId);
      expect(secretIdRows(env).map((r) => r.accessor)).toEqual(['new1acc-hub-ai']);
      expect(vault.calls).not.toContain('destroyed:hub-ai:new1acc-hub-ai');
      expect(vault.has(OLD.hubAi)).toBe(false);
      expect(events(out.lines(), 'vault_rotation_kit_error_after_write')).toMatchObject([{ role: 'hub-ai', step: 'mirror' }]);
      expect(events(out.lines(), 'vault_rotation_kit_readback_fallback')).toHaveLength(fallbacks);
      expect(send).toHaveBeenCalledTimes(1);
      expectNoSecrets(vault, out.text(), JSON.stringify(report), JSON.stringify(send.mock.calls));
    }
  });

  it('M1: the D1 store only replaces the row the current id came from; a row changed meanwhile wins and the new id is destroyed', async () => {
    const { env, vault } = await setup({ 'hub-ai': { expiresInDays: 6, createdDaysAgo: 84 } });
    const db = raw(env);
    const winner = 'sid-hub-ai-WINNER-5555';
    const cipher = await sealToken(env, 'vault-secret-id:hub-ai', winner);
    vault.onCreate = () => db.exec(`INSERT INTO vault_secret_ids (role, cipher, accessor, created_at, expires_at)
      VALUES ('hub-ai', '${cipher}', 'otheracc-hub-ai', '2026-11-22T03:00:00.000Z', NULL)`);
    const out = captureConsole();
    const report = await runVaultRotation(env, NOW, vault.fetch);
    expect(report.failed).toEqual([{ role: 'hub-ai', step: 'store' }]);
    expect(secretIdRows(env).map((r) => [r.role, r.accessor])).toEqual([['hub-ai', 'otheracc-hub-ai']]);
    expect(vault.calls).toContain('destroyed:hub-ai:new1acc-hub-ai');
    expect(vault.has(OLD.hubAi)).toBe(true);
    expect(events(out.lines(), 'vault_rotation_store_conflict')).toEqual([{ event: 'vault_rotation_store_conflict', role: 'hub-ai' }]);
    // The kit copy names the id the hub uses (the winner's), not the destroyed one.
    expect(vault.store.get('projects/request-tracking/kit')!.VAULT_HUB_AI_SECRET_ID).toBe(winner);
    expectNoSecrets(vault, out.text(), JSON.stringify(report));
    expect(out.text() + JSON.stringify(report)).not.toContain(winner);
  });

  it('M1: one changing pass at a time: a held lease skips (busy) and the cron gives its day back; dry runs need no lease', async () => {
    const { env, vault } = await setup({ 'hub-ai': { expiresInDays: 9, createdDaysAgo: 81 } });
    const db = raw(env);
    db.exec(`INSERT INTO settings (key, value, updated_at) VALUES ('vault_rotation_lease', '${NOW + LEASE_MS}:other-pass', '2026-11-22T03:00:00.000Z')`);
    const out = captureConsole();
    expect(await vaultRotationStatus(ctxOf(env, CLOUD), { dryRun: false, forceRole: 'hub-ai' }, vault.fetch, NOW))
      .toEqual({ dry_run: false, skipped: 'busy', checked: [], failed: [] });
    expect(await runVaultRotation(env, NOW, vault.fetch)).toMatchObject({ skipped: 'busy' });
    expect(vault.calls).toEqual([]);
    expect(events(out.lines(), 'vault_rotation_skipped').map((e) => e.reason)).toEqual(['busy', 'busy']);
    const dry = await checkVaultSecretIds(env, NOW, { dryRun: true, fetcher: vault.fetch });
    expect(dry.checked.map((c) => [c.role, c.due])).toEqual([['hub-ai', true], ['hub-kit-writer', false], ['hub-admin', false]]);
    // The lease runs out: the same day's next tick runs the rotation (the busy run gave the day back).
    const later = NOW + LEASE_MS;
    expect((await runVaultRotation(env, later, vault.fetch)).checked.find((c) => c.role === 'hub-ai')).toMatchObject({ rotated: true });
    expect(await runVaultRotation(env, later + 60_000, vault.fetch)).toMatchObject({ skipped: 'not_due' });
  });

  it('M2: a secret id the hub cannot read (bad cipher, no table) is a Vault failure for kit reads: status 0 and the cooldown', async () => {
    const { env, vault } = await setup();
    const db = raw(env);
    db.exec(`INSERT INTO vault_secret_ids (role, cipher, accessor, created_at, expires_at)
      VALUES ('hub-ai', 'bm90LWEtY2lwaGVyLWF0LWFsbC0xMjM0NTY3ODkw', 'badacc-hub-ai', '2026-11-22T03:00:00.000Z', NULL)`);
    resetVaultTokenCache();
    const out = captureConsole();
    const error = await readVaultKit(env, 'request-tracking', vault.fetch, NOW).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(VaultError);
    expect(error).toMatchObject({ status: 0, message: 'vault secret id unavailable' });
    // A Vault-held kit answers 503 KIT_UNAVAILABLE and the isolate cools down.
    await expect(openKit(env, 'request-tracking')).rejects.toMatchObject({ status: 503, code: 'KIT_UNAVAILABLE' });
    expect(vaultCoolingDown(Date.now())).toBe(true);
    resetVaultTokenCache();
    db.exec('DROP TABLE vault_secret_ids');
    await expect(readVaultKit(env, 'request-tracking', vault.fetch, NOW)).rejects.toMatchObject({ status: 0, message: 'vault secret id unavailable' });
    expect(events(out.lines(), 'vault_secret_id_unavailable').map((e) => e.role)).toEqual(['hub-ai', 'hub-ai', 'hub-ai']);
    // Only the error's name is logged, never its message (a D1 message would name the table, a crypto one its input).
    expect(events(out.lines(), 'vault_secret_id_unavailable').every((e) => /^[A-Za-z]+$/.test(String(e.error)))).toBe(true);
    expect(out.text()).not.toContain('no such table');
    expectNoSecrets(vault, out.text());
  });

  it('D: runs once per Vietnam day', async () => {
    const { env, vault } = await setup();
    captureConsole();
    expect((await runVaultRotation(env, NOW, vault.fetch)).checked).toHaveLength(3);
    vault.calls.length = 0;
    expect(await runVaultRotation(env, NOW + 3 * 3_600_000, vault.fetch)).toEqual({ dry_run: false, skipped: 'not_due', checked: [], failed: [] });
    expect(vault.calls).toEqual([]);
    expect((await runVaultRotation(env, NOW + DAY, vault.fetch)).checked).toHaveLength(3);
  });

  it('D: missing hub-admin ids or Vault not configured: skip with a warning, no Vault call', async () => {
    const { env, vault } = await setup({}, false);
    const out = captureConsole();
    expect(await runVaultRotation(env, NOW, vault.fetch)).toEqual({ dry_run: false, skipped: 'no_admin_creds', checked: [], failed: [] });
    expect(events(out.lines(), 'vault_rotation_skipped')).toMatchObject([{ reason: 'no_admin_creds' }]);
    expect(vault.calls.filter((c) => !c.startsWith('login:hub-ai'))).toEqual([]);

    const bare = testEnv({ OPS_VAULT_KEY: VAULT_KEY } as never);
    expect(await runVaultRotation(bare, NOW, vault.fetch)).toMatchObject({ skipped: 'not_configured', checked: [] });
    expect(events(out.lines(), 'vault_rotation_skipped').map((e) => e.reason)).toEqual(['no_admin_creds', 'not_configured']);
  });

  it('a writer id Vault does not know is reported, not rotated, unless forced (nothing old to destroy)', async () => {
    const { env, vault } = await setup();
    vault.secrets.delete(OLD.writer);
    captureConsole();
    const report = await checkVaultSecretIds(env, NOW, { dryRun: false, fetcher: vault.fetch });
    expect(report.failed).toEqual([{ role: 'hub-kit-writer', step: 'lookup' }]);
    expect(vault.createdIds).toEqual([]);
    const forced = await checkVaultSecretIds(env, NOW, { dryRun: false, force: 'hub-kit-writer', fetcher: vault.fetch });
    expect(forced.failed).toEqual([]);
    expect(forced.checked.find((c) => c.role === 'hub-kit-writer')).toMatchObject({ days_left: null, rotated: true, accessor_prefix: '' });
    expect(vault.calls.filter((c) => c.startsWith('destroyed:'))).toEqual([]);
    expect(secretIdRows(env).map((r) => r.role)).toEqual(['hub-kit-writer']);
  });

  it('never throws out of the cron job, even when D1 itself fails', async () => {
    const env = { ...vaultEnv(), DB: { prepare: () => { throw new Error('D1_ERROR: unavailable'); } } } as unknown as Env;
    const out = captureConsole();
    await expect(runVaultRotation(env, NOW, fakeVault(NOW).fetch)).resolves.toEqual({ dry_run: false, checked: [], failed: [{ role: 'all', step: 'unexpected' }] });
    expect(events(out.lines(), 'vault_rotation_failed')).toEqual([{ event: 'vault_rotation_failed', role: 'all', step: 'unexpected', status: 0 }]);
  });

  it('a hub-ai id that no longer logs in leaves the request-tracking kit (held in Vault) unreadable: reported as admin_creds', async () => {
    const { env, vault } = await setup();
    vault.secrets.delete(OLD.hubAi);
    captureConsole();
    const report = await checkVaultSecretIds(env, NOW, { dryRun: false, fetcher: vault.fetch });
    expect(report.failed).toEqual([{ role: 'hub-admin', step: 'admin_creds' }]);
    expect(vault.createdIds).toEqual([]);
  });
});

describe('vault_rotation_status', () => {
  it('F: refuses an actor that is not the owner, the iMac or a cloud session', async () => {
    const { env, vault } = await setup();
    await expect(vaultRotationStatus(ctxOf(env, PARTNER), { dryRun: true, forceRole: null }, vault.fetch, NOW)).rejects.toThrow(/owner, the iMac or a cloud session/);
    await expect(vaultRotationStatus(ctxOf(env, { ...AGENT, id: 'agent:hub-ops' }), { dryRun: true, forceRole: null }, vault.fetch, NOW)).rejects.toMatchObject({ status: 403 });
    expect(vault.calls).toEqual([]);
    expect(() => parseRotationRole('root')).toThrow(/force_role/);
    expect(parseRotationRole(undefined)).toBeNull();
  });

  it('F: dry run reports what is due and changes nothing, even with force_role', async () => {
    const { env, vault } = await setup({ 'hub-ai': { expiresInDays: 8, createdDaysAgo: 82 } });
    const out = captureConsole();
    const report = await vaultRotationStatus(ctxOf(env, CLOUD), { dryRun: true, forceRole: 'hub-kit-writer' }, vault.fetch, NOW);
    expect(report.dry_run).toBe(true);
    expect(report.checked.map((c) => [c.role, c.days_left, c.due, c.rotated])).toEqual([
      ['hub-ai', 8, true, false], ['hub-kit-writer', null, true, false], ['hub-admin', 300, false, false],
    ]);
    expect(vault.createdIds).toEqual([]);
    expect(vault.calls.filter((c) => c.startsWith('secret-id:') || c.startsWith('destroyed:'))).toEqual([]);
    expect(secretIdRows(env)).toEqual([]);
    expect(vault.has(OLD.hubAi) && vault.has(OLD.writer) && vault.has(OLD.admin)).toBe(true);
    expectNoSecrets({ ...vault, createdIds: ['x-unused-1', 'x-unused-2'] } as Fake, out.text(), JSON.stringify(report));
  });

  it('L2: force_role hub-kit-writer is refused when the hub has no writer AppRole', async () => {
    const env = testEnv({ OPS_VAULT_KEY: VAULT_KEY, VAULT_ADDR: ADDR, VAULT_HUB_AI_ROLE_ID: ROLE_IDS['hub-ai'], VAULT_HUB_AI_SECRET_ID: OLD.hubAi } as never);
    const vault = fakeVault(NOW);
    await expect(vaultRotationStatus(ctxOf(env, CLOUD), { dryRun: false, forceRole: 'hub-kit-writer' }, vault.fetch, NOW))
      .rejects.toMatchObject({ status: 400, message: expect.stringMatching(/writer AppRole/) });
    expect(vault.calls).toEqual([]);
  });

  it('F: force_role with dry_run=false rotates that role now, whatever its expiry', async () => {
    const { env, vault } = await setup();
    captureConsole();
    const report = await vaultRotationStatus(ctxOf(env, CLOUD), { dryRun: false, forceRole: 'hub-kit-writer' }, vault.fetch, NOW);
    expect(report.checked.map((c) => [c.role, c.rotated])).toEqual([['hub-ai', false], ['hub-kit-writer', true], ['hub-admin', false]]);
    expect(vault.metadata).toEqual([{ by: 'rt-hub', reason: 'forced' }]);
    expect(secretIdRows(env).map((r) => r.role)).toEqual(['hub-kit-writer']);
    expect(vault.has(OLD.writer)).toBe(false);
  });
});
