import { forbidden, invalid, type Env } from '../env';
import type { Ctx } from './context';
import { logKit } from './cloudPass';
import { openToken } from './opsVault';
import { VaultClient, VaultError, type Fetcher } from './vaultClient';
import { secretIdFor, type HubRole } from './vaultSecretIds';

/**
 * Project kits in dl-vault (RT-0653, ADR 0101). The hub reads `kv/projects/<project_id>/kit` with the read-only AppRole
 * `hub-ai` (Worker secrets VAULT_ADDR, VAULT_HUB_AI_ROLE_ID, VAULT_HUB_AI_SECRET_ID); a one-time import copies every D1 kit
 * there with the single-use `importer` AppRole, whose ids sit in request-tracking's own kit. Since slice 2 the AppRole
 * `hub-kit-writer` (VAULT_KIT_WRITER_ROLE_ID / _SECRET_ID) writes and deletes kits, so Vault is the system of record and
 * D1 keeps the index (names, kit_sha256). Nothing here returns or logs a value: only names, counts and sha256 digests.
 */

/** The project whose kit holds the importer AppRole ids (VAULT_KIT_IMPORTER_ROLE_ID / _SECRET_ID). */
export const IMPORTER_KIT_PROJECT = 'request-tracking';

export const kitPath = (projectId: string): string => `projects/${projectId}/kit`;

export const vaultConfigured = (env: Env): boolean =>
  Boolean(env.VAULT_ADDR?.trim() && env.VAULT_HUB_AI_ROLE_ID?.trim() && env.VAULT_HUB_AI_SECRET_ID?.trim());

/** Vault is readable and the hub holds the `hub-kit-writer` AppRole ids: kit changes go to Vault (slice 2). */
export const vaultWritable = (env: Env): boolean =>
  vaultConfigured(env) && Boolean(env.VAULT_KIT_WRITER_ROLE_ID?.trim() && env.VAULT_KIT_WRITER_SECRET_ID?.trim());

/** sha256 hex of a kit with its names sorted, so two kits with the same names and values give the same digest. */
export async function kitDigest(kit: Record<string, string>): Promise<string> {
  const canonical = JSON.stringify(Object.keys(kit).sort().map((name) => [name, kit[name]]));
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(canonical));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

interface CachedToken { key: string; token: string; expiresAt: number }
/**
 * hub-ai and hub-kit-writer tokens per isolate, kept apart and renewed a minute before their lease ends. The key names
 * Vault, the role id and where the secret id came from (`env`, or `d1:<accessor>` once rotated, RT-0668); the secret id
 * is resolved again at each renewal, so a rotation done by another isolate is picked up at this one's next login.
 */
const tokens: Record<HubRole, CachedToken | null> = { 'hub-ai': null, 'hub-kit-writer': null };

/** After a Vault failure on the session read path, this isolate skips Vault for a while instead of waiting on it again. */
export const VAULT_COOLDOWN_MS = 60_000;
let vaultDownUntil = 0;

/** Test seam: forget the cached hub-ai and writer tokens and any cooldown. */
export function resetVaultTokenCache(): void {
  tokens['hub-ai'] = null;
  tokens['hub-kit-writer'] = null;
  vaultDownUntil = 0;
}

/** Forgets one role's cached token, so its next call logs in with the secret id just rotated in (RT-0668). */
export function resetVaultRoleToken(role: HubRole): void {
  tokens[role] = null;
}

/** True while a recent failure keeps this isolate off Vault (cloud_secrets then reads D1). */
export const vaultCoolingDown = (now: number): boolean => now < vaultDownUntil;

/** Records a failure on the session read path: Vault is skipped for VAULT_COOLDOWN_MS. */
export function markVaultDown(now: number): void {
  vaultDownUntil = now + VAULT_COOLDOWN_MS;
}

/** The AppRole role id the hub holds for a role (Worker secrets; a rotation changes only the secret id). */
export const hubRoleId = (env: Env, role: HubRole): string =>
  String((role === 'hub-ai' ? env.VAULT_HUB_AI_ROLE_ID : env.VAULT_KIT_WRITER_ROLE_ID) ?? '').trim();

async function roleToken(env: Env, client: VaultClient, now: number, role: HubRole): Promise<string> {
  const base = `${env.VAULT_ADDR}|${hubRoleId(env, role)}|`;
  const cached = tokens[role];
  if (cached && cached.key.startsWith(base) && cached.expiresAt > now) return cached.token;
  let resolved: { secretId: string; source: string };
  try {
    resolved = await secretIdFor(env, role);
  } catch (error) {
    // No vault_secret_ids table (migration 0100 not applied), a cipher that does not open, a D1 error: to the callers this
    // is Vault being unavailable (status 0: kit_vault_unavailable and the cooldown). Only the error's name is logged, never
    // its message: a D1 or crypto message is not ours to vouch for.
    console.error(JSON.stringify({ event: 'vault_secret_id_unavailable', role, error: error instanceof Error ? error.name : 'unknown' }));
    throw new VaultError('vault secret id unavailable', 0);
  }
  const { secretId, source } = resolved;
  const login = await client.login(hubRoleId(env, role), secretId);
  tokens[role] = { key: base + source, token: login.token, expiresAt: now + Math.max(0, login.ttlMs - 60_000) };
  return login.token;
}

const hubAiToken = (env: Env, client: VaultClient, now: number): Promise<string> => roleToken(env, client, now, 'hub-ai');
const kitWriterToken = (env: Env, client: VaultClient, now: number): Promise<string> => roleToken(env, client, now, 'hub-kit-writer');

/** Runs one writer call; a revoked or expired cached token is replaced by one more login and the call retried once. */
async function asWriter<T>(env: Env, client: VaultClient, now: number, work: (token: string) => Promise<T>): Promise<T> {
  if (!vaultWritable(env)) throw new VaultError('vault kit writer is not configured', -1);
  const token = await kitWriterToken(env, client, now);
  try {
    return await work(token);
  } catch (error) {
    if (error instanceof VaultError && error.status === 403 && tokens['hub-kit-writer']?.token === token) {
      tokens['hub-kit-writer'] = null;
      return work(await kitWriterToken(env, client, now));
    }
    throw error;
  }
}

/** A project's kit from Vault with hub-ai, or null when Vault has none. Throws VaultError when Vault cannot answer. */
export async function readVaultKit(env: Env, projectId: string, fetcher?: Fetcher, now = Date.now()): Promise<Record<string, string> | null> {
  const client = new VaultClient(String(env.VAULT_ADDR), fetcher);
  const token = await hubAiToken(env, client, now);
  try {
    return await client.read(token, kitPath(projectId));
  } catch (error) {
    // A revoked or expired token: log in once more and retry.
    if (error instanceof VaultError && error.status === 403 && tokens['hub-ai']?.token === token) {
      tokens['hub-ai'] = null;
      return client.read(await hubAiToken(env, client, now), kitPath(projectId));
    }
    throw error;
  }
}

/**
 * Writes a project's kit to Vault with hub-kit-writer, then reads it back with hub-ai and compares sha256 digests. Throws
 * VaultError when Vault refuses, fails, or the read-back is missing or different (409): the caller then writes nothing.
 */
export async function writeVaultKit(
  env: Env, projectId: string, kit: Record<string, string>, fetcher?: Fetcher, now = Date.now(),
): Promise<{ version: number; sha256: string }> {
  const client = new VaultClient(String(env.VAULT_ADDR), fetcher);
  const version = await asWriter(env, client, now, (token) => client.write(token, kitPath(projectId), kit));
  const sha256 = await kitDigest(kit);
  const back = await readVaultKit(env, projectId, fetcher, now);
  if (!back || (await kitDigest(back)) !== sha256) throw new VaultError(`vault kit write not confirmed for kv/${kitPath(projectId)}`, 409);
  return { version, sha256 };
}

/** Deletes every version of a project's kit in Vault with hub-kit-writer (already gone counts as done). */
export async function deleteVaultKit(env: Env, projectId: string, fetcher?: Fetcher, now = Date.now()): Promise<void> {
  const client = new VaultClient(String(env.VAULT_ADDR), fetcher);
  await asWriter(env, client, now, (token) => client.remove(token, kitPath(projectId)));
}

export const trustedKitActor = (ctx: Ctx): boolean => ctx.actor.kind === 'owner' || ctx.actor.id === 'agent:imac' || ctx.actor.id === 'agent:cloud';

export type StripSkipReason = 'no_kit' | 'already_vault' | 'vault_missing' | 'vault_mismatch' | 'vault_error' | 'changed_concurrently';
export interface StripReport {
  stripped: Array<{ project_id: string; names: string[]; sha256: string }>;
  skipped: Array<{ project_id: string; reason: StripSkipReason }>;
  dry_run: boolean;
}

/**
 * Removes the D1-sealed copy of the kits named once Vault holds an identical one (sha256 of the sorted pairs): the row
 * keeps its names, cipher becomes '' and kit_sha256 the digest. A missing or different Vault copy is never stripped. The
 * update is conditional on the old cipher, so a kit changed meanwhile is skipped. Owner, iMac or a cloud session only.
 */
export async function stripD1Kits(ctx: Ctx, projectIds: string[], dryRun: boolean, fetcher?: Fetcher, now = Date.now()): Promise<StripReport> {
  const env = ctx.env;
  if (!trustedKitActor(ctx)) throw forbidden('Only the owner, the iMac or a cloud session may strip D1 kits.');
  if (!vaultConfigured(env)) throw forbidden('Vault is not configured on the hub (VAULT_ADDR, VAULT_HUB_AI_ROLE_ID, VAULT_HUB_AI_SECRET_ID).');
  const ids = [...new Set(projectIds.map((id) => String(id).trim()).filter(Boolean))];
  if (ids.length < 1 || ids.length > 50) throw invalid('project_ids needs 1 to 50 project ids.');
  for (const id of ids) {
    if (!(await env.DB.prepare('SELECT id FROM projects WHERE id = ?').bind(id).first())) throw invalid(`Unknown project ${id}.`);
  }
  const report: StripReport = { stripped: [], skipped: [], dry_run: dryRun };
  for (const projectId of ids) {
    const row = await env.DB.prepare('SELECT cipher FROM cloud_kits WHERE project_id = ?').bind(projectId).first<{ cipher: string }>();
    if (!row) { report.skipped.push({ project_id: projectId, reason: 'no_kit' }); continue; }
    if (row.cipher === '') { report.skipped.push({ project_id: projectId, reason: 'already_vault' }); continue; }
    const d1 = JSON.parse(await openToken(env, `cloud-kit:${projectId}`, row.cipher)) as Record<string, string>;
    let vault: Record<string, string> | null;
    try {
      vault = await readVaultKit(env, projectId, fetcher, now);
    } catch (error) {
      // One project's Vault failure skips that project only; the rest of the batch goes on (RT-0653 review).
      if (!(error instanceof VaultError)) throw error;
      console.warn(JSON.stringify({ event: 'kit_strip_vault_error', project_id: projectId, status: error.status, error: error.message }));
      report.skipped.push({ project_id: projectId, reason: 'vault_error' });
      continue;
    }
    if (!vault) { report.skipped.push({ project_id: projectId, reason: 'vault_missing' }); continue; }
    const sha256 = await kitDigest(d1);
    if ((await kitDigest(vault)) !== sha256) { report.skipped.push({ project_id: projectId, reason: 'vault_mismatch' }); continue; }
    if (!dryRun) {
      const result = await env.DB.prepare("UPDATE cloud_kits SET cipher = '', kit_sha256 = ? WHERE project_id = ? AND cipher = ?")
        .bind(sha256, projectId, row.cipher).run();
      if ((result.meta?.changes ?? 0) === 0) { report.skipped.push({ project_id: projectId, reason: 'changed_concurrently' }); continue; }
      await logKit(env, projectId, 'strip_d1', Object.keys(d1), ctx.actor.id, now);
    }
    report.stripped.push({ project_id: projectId, names: Object.keys(d1).sort(), sha256 });
  }
  console.log(JSON.stringify({
    event: 'kit_d1_stripped', dry_run: dryRun, stripped: report.stripped.map((r) => r.project_id),
    skipped: report.skipped.map((r) => r.project_id),
  }));
  return report;
}

export interface KitImportRow { project_id: string; names: number; version: number; sha256: string; match: boolean }
export interface KitImportReport {
  imported: KitImportRow[];
  failed: Array<{ project_id: string; error: string }>;
  /** Kits already held in Vault (D1 cipher ''): nothing to copy. */
  skipped: Array<{ project_id: string; reason: 'already_vault' }>;
  /** What hub-ai got on kv/admin (read and write): both must be 403. */
  admin_probe: { read: number; write: number };
}

async function statusOf(work: () => Promise<unknown>): Promise<number> {
  try {
    await work();
    return 200;
  } catch (error) {
    if (error instanceof VaultError) return error.status;
    throw error;
  }
}

/**
 * Copies every D1 kit to `kv/projects/<p>/kit` with the importer AppRole (one login: its secret id is single use), then
 * reads each back with hub-ai and compares sha256 digests. Owner, iMac or a cloud session only.
 */
export async function importKitsToVault(ctx: Ctx, fetcher?: Fetcher, now = Date.now()): Promise<KitImportReport> {
  const env = ctx.env;
  if (!trustedKitActor(ctx)) throw forbidden('Only the owner, the iMac or a cloud session may import kits into Vault.');
  if (!vaultConfigured(env)) throw forbidden('Vault is not configured on the hub (VAULT_ADDR, VAULT_HUB_AI_ROLE_ID, VAULT_HUB_AI_SECRET_ID).');
  const { results } = await env.DB.prepare('SELECT project_id, cipher FROM cloud_kits ORDER BY project_id').all<{ project_id: string; cipher: string }>();
  const kits = new Map<string, Record<string, string>>();
  const skipped: KitImportReport['skipped'] = [];
  for (const row of results) {
    if (row.cipher === '') skipped.push({ project_id: row.project_id, reason: 'already_vault' });
    else kits.set(row.project_id, JSON.parse(await openToken(env, `cloud-kit:${row.project_id}`, row.cipher)) as Record<string, string>);
  }
  const own = kits.get(IMPORTER_KIT_PROJECT) ?? {};
  const roleId = own.VAULT_KIT_IMPORTER_ROLE_ID?.trim();
  const secretId = own.VAULT_KIT_IMPORTER_SECRET_ID?.trim();
  if (!roleId || !secretId) throw forbidden(`The ${IMPORTER_KIT_PROJECT} kit has no VAULT_KIT_IMPORTER_ROLE_ID / VAULT_KIT_IMPORTER_SECRET_ID.`);

  const client = new VaultClient(String(env.VAULT_ADDR), fetcher);
  const importer = await client.login(roleId, secretId);
  const report: KitImportReport = { imported: [], failed: [], skipped, admin_probe: { read: 0, write: 0 } };
  for (const [projectId, kit] of kits) {
    try {
      const version = await client.write(importer.token, kitPath(projectId), kit);
      const back = await readVaultKit(env, projectId, fetcher, now);
      const sha256 = await kitDigest(kit);
      report.imported.push({ project_id: projectId, names: Object.keys(kit).length, version, sha256, match: back !== null && (await kitDigest(back)) === sha256 });
    } catch (error) {
      report.failed.push({ project_id: projectId, error: error instanceof VaultError ? error.message : (error instanceof Error ? error.name : 'unknown') });
    }
  }
  const hub = await hubAiToken(env, client, now);
  report.admin_probe = {
    read: await statusOf(() => client.read(hub, 'admin/probe')),
    write: await statusOf(() => client.write(hub, 'admin/probe', { probe: 'hub-ai' })),
  };
  console.log(JSON.stringify({
    event: 'kit_vault_import', projects: report.imported.length, mismatched: report.imported.filter((r) => !r.match).map((r) => r.project_id),
    failed: report.failed.map((f) => f.project_id), skipped: skipped.map((r) => r.project_id), admin_probe: report.admin_probe,
  }));
  return report;
}
