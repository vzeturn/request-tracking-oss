import { AppError, forbidden, invalid, type Env } from '../env';
import { isDevPhase } from './devPhase';
import { recordAnomaly } from './aiAnomaly';
import type { Ctx } from './context';
import { signText } from './fileLinks';
import { deleteVaultKit, kitDigest, markVaultDown, readVaultKit, vaultConfigured, vaultCoolingDown, vaultWritable, writeVaultKit } from './kitVault';
import { openToken, sealToken } from './opsVault';
import { VaultError } from './vaultClient';
import { loadRow } from './requests';
import { effectiveKitNames, inheritedKitNames, sharedKitExists, sharedScopesOf } from './sharedKits';

/**
 * Cloud lane (RT-0253, ADR 0044). A Claude cloud session cannot reach the hub's user-scope MCP, so the watcher issues it
 * a pass for the one request it works: `/mcp/cloud` with that pass lets it read the request, keep tasks and progress
 * current, comment, upload proof and read the project's cloud kit. The pass names one request, expires, and is revoked
 * when the iMac takes the request back; every call stamps last_seen_at so the watcher sees a stalled session early.
 *
 * The cloud kit is the set of secrets the owner allows in the cloud for a project, sealed like the ops vault. Deploy keys
 * (Fly, Cloudflare) go in it so the cloud session can merge, deploy and deliver under each repo's own approval rules
 * (owner, 2026-11-19). Since 2026-11-20 the owner hands every key the cloud needs to it, ops, root and signing keys
 * included, so the iMac is needed only for what physically needs it (ADR 0044 amendment); names are no longer filtered.
 *
 * Since RT-0308 (ADR 0051) the kit is the primary key source: rotation writes into it (merge/remove), the iMac pulls it
 * back, and every change or read is logged by name in cloud_kit_log, never by value.
 */

export const PASS_HOURS = 4;
const PREFIX = 'cp';
const NAME = /^[A-Z][A-Z0-9_]{1,63}$/;
const MAX_KIT_BYTES = 64 * 1024;

/** RT-0781 (ADR 0111): the hub's own Access service token, handed to a session so its /mcp calls pass the edge once a door is enforced. */
export interface CloudPassAccess { client_id: string; client_secret: string }
export interface CloudPass { token: string; mcp_url: string; expires_at: string; secret_names: string[]; access?: CloudPassAccess }
export interface CloudPassState { request_id: number; session: string; expires_at: string; revoked: boolean; last_seen_at: string | null }

const message = (requestId: number, expires: number): string => `cloud:${requestId}:${expires}`;
const secretOf = (env: Env): string => {
  if (!env.FILE_LINK_SECRET) throw new AppError(503, 'UNAVAILABLE', 'Cloud passes are off: FILE_LINK_SECRET is not set.');
  return env.FILE_LINK_SECRET;
};
const agentOnly = (ctx: Ctx): void => {
  if (ctx.actor.kind !== 'agent' && ctx.actor.kind !== 'owner') throw forbidden();
};
export const kitAad = (projectId: string): string => `cloud-kit:${projectId}`;
/**
 * Pulling values back is for the owner, the iMac watcher and cloud sessions (same authority as the iMac since RT-0451),
 * never the hub's own ops agent.
 */
export const TRUSTED_AGENTS: readonly string[] = ['agent:imac', 'agent:cloud'];
const pullerOnly = (ctx: Ctx): void => {
  if (ctx.actor.kind !== 'owner' && !TRUSTED_AGENTS.includes(ctx.actor.id)) throw forbidden('Only the owner, the iMac or a cloud session may pull a cloud kit.');
};

export type KitAction = 'replace' | 'merge' | 'remove' | 'pull' | 'cloud_read' | 'strip_d1';
export async function logKit(env: Env, projectId: string, action: KitAction, names: string[], actor: string, now: number): Promise<void> {
  await env.DB.prepare('INSERT INTO cloud_kit_log (project_id, action, names, actor, at) VALUES (?, ?, ?, ?, ?)')
    .bind(projectId, action, JSON.stringify([...names].sort()), actor, new Date(now).toISOString()).run();
}

/**
 * Kit names only the hub itself uses (RT-0609, ADR 0099): a project's Cloudflare Access service token for its ops channel,
 * `OPS_<PROJECT>_CF_ACCESS_CLIENT_ID/SECRET`. They are never handed to a session (cloud_secrets, kit keys); a session
 * holding the console's Bearer would otherwise hold both halves. A `_<PROJECT>` suffix (request_capability's copy form)
 * is hub-only too.
 */
export const HUB_ONLY_KIT_NAME = /^OPS_[A-Z0-9_]+_CF_ACCESS_CLIENT_(ID|SECRET)(_[A-Z0-9_]+)?$/;

/** The kit without its hub-only names, for anything handed to a session. */
export const sessionView = (secrets: Record<string, string>): Record<string, string> =>
  Object.fromEntries(Object.entries(secrets).filter(([name]) => !HUB_ONLY_KIT_NAME.test(name)));

/** A kit's D1 row: `cipher` sealed under OPS_VAULT_KEY, or '' when the value is held in Vault with digest kit_sha256. */
interface KitRow { cipher: string; kit_sha256: string | null }
async function readKitRow(env: Env, projectId: string): Promise<KitRow | null> {
  return env.DB.prepare('SELECT cipher, kit_sha256 FROM cloud_kits WHERE project_id = ?').bind(projectId).first<KitRow>();
}
const vaultHeld = (row: KitRow | null): boolean => row !== null && row.cipher === '';

const kitUnavailable = (projectId: string, reason: string): AppError =>
  new AppError(503, 'KIT_UNAVAILABLE', `The kit of ${projectId} is held in Vault and cannot be read now (${reason}).`);

/**
 * A Vault-held kit (RT-0653 slice 2): read with hub-ai and served only when its sha256 equals the D1 index. There is no
 * D1 copy to fall back to, so every failure is a 503 naming the project and the reason, never an empty kit. A network
 * or 5xx failure cools the isolate down as on the session path, and reads during the cooldown fail at once.
 */
async function vaultHeldKit(env: Env, projectId: string, sha256: string | null, now: number): Promise<Record<string, string>> {
  const fail = (reason: string): AppError => {
    console.warn(JSON.stringify({ event: 'kit_vault_unavailable', project_id: projectId, held: 'vault', error: reason }));
    return kitUnavailable(projectId, reason);
  };
  if (!vaultConfigured(env)) throw fail('Vault is not configured on the hub');
  if (vaultCoolingDown(now)) throw fail('Vault cooling down after a failure');
  let kit: Record<string, string> | null;
  try {
    kit = await readVaultKit(env, projectId, undefined, now);
  } catch (error) {
    if (!(error instanceof VaultError)) throw error;
    if (error.status === 0 || error.status >= 500) markVaultDown(now);
    throw fail(error.message);
  }
  if (!kit) throw fail('missing in Vault');
  // A Vault write whose D1 index update was lost (or two writers racing) leaves this state; a full replace heals it.
  if (!sha256 || (await kitDigest(kit)) !== sha256) throw fail('sha256 differs from the D1 index; set_cloud_kit with the whole kit (no merge) heals it');
  return kit;
}

export async function openKit(env: Env, projectId: string): Promise<Record<string, string>> {
  const row = await readKitRow(env, projectId);
  if (!row) return {};
  if (vaultHeld(row)) return vaultHeldKit(env, projectId, row.kit_sha256, Date.now());
  return JSON.parse(await openToken(env, kitAad(projectId), row.cipher)) as Record<string, string>;
}

/** Without the writer AppRole a Vault-held kit cannot change: refuse instead of writing a D1 copy over it. */
async function refuseVaultHeldWithoutWriter(env: Env, projectId: string): Promise<void> {
  if (vaultWritable(env)) return;
  if (vaultHeld(await readKitRow(env, projectId))) {
    throw new AppError(503, 'KIT_UNAVAILABLE', `The kit of ${projectId} is held in Vault and the hub has no Vault writer.`);
  }
}

/**
 * Stores a non-empty kit. With the Vault writer: Vault first (written, read back and digest-checked; a failure throws and
 * D1 is not touched), then the D1 index row with cipher '' and kit_sha256. Without it: sealed in D1 as before.
 */
async function storeKit(env: Env, projectId: string, kit: Record<string, string>, actor: string, now: number): Promise<void> {
  let cipher: string;
  let sha256: string | null = null;
  if (vaultWritable(env)) {
    sha256 = (await writeVaultKit(env, projectId, kit, undefined, now)).sha256;
    cipher = '';
  } else {
    cipher = await sealToken(env, kitAad(projectId), JSON.stringify(kit));
  }
  await env.DB.prepare(
    `INSERT INTO cloud_kits (project_id, cipher, names, updated_by, updated_at, kit_sha256) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT (project_id) DO UPDATE SET cipher = excluded.cipher, names = excluded.names,
       updated_by = excluded.updated_by, updated_at = excluded.updated_at, kit_sha256 = excluded.kit_sha256`,
  ).bind(projectId, cipher, JSON.stringify(Object.keys(kit).sort()), actor, new Date(now).toISOString(), sha256).run();
}

async function kitNames(env: Env, projectId: string): Promise<string[]> {
  const row = await env.DB.prepare('SELECT names FROM cloud_kits WHERE project_id = ?').bind(projectId).first<{ names: string }>();
  return row ? (JSON.parse(row.names) as string[]) : [];
}

/**
 * The shared layers of `projectId` merged, least specific first (RT-1304); `read` opens one scope. A scope with no kit
 * adds nothing.
 */
async function sharedLayers(env: Env, projectId: string, read: (scope: string) => Promise<Record<string, string> | null>): Promise<Record<string, string>> {
  let merged: Record<string, string> = {};
  for (const scope of await sharedScopesOf(env, projectId)) merged = { ...merged, ...((await read(scope)) ?? {}) };
  return merged;
}

/** The kit a holder of `projectId` works with: the shared scopes under the project's own kit (own names win). */
export async function effectiveKit(env: Env, projectId: string): Promise<Record<string, string>> {
  return { ...(await sharedLayers(env, projectId, (scope) => openKit(env, scope))), ...(await openKit(env, projectId)) };
}

/**
 * The kit a cloud session of `projectId` reads at the hub, as `kitForSession` serves each layer: the shared scopes
 * (RT-1304) under the project's own kit, own names winning. The hub's own services that act for a session (the git relay,
 * RT-1314) read keys through this, so a key moved to a shared scope stays visible to them.
 */
export async function sessionKitOf(env: Env, projectId: string, now = Date.now()): Promise<Record<string, string>> {
  const shared = await sharedLayers(env, projectId, async (scope) => (await kitForSession(env, scope, now)).kit);
  return { ...shared, ...((await kitForSession(env, projectId, now)).kit ?? {}) };
}

const ACCESS_KIT_PROJECT = 'request-tracking';

/** The caller service token of the hub's MCP doors, from the hub's own kit; undefined while none is issued or the kit is unreadable. */
export async function mcpAccessOf(env: Env): Promise<CloudPassAccess | undefined> {
  try {
    const kit = await openKit(env, ACCESS_KIT_PROJECT);
    const id = kit.HUB_MCP_ACCESS_CLIENT_ID;
    const secret = kit.HUB_MCP_ACCESS_CLIENT_SECRET;
    return id && secret ? { client_id: id, client_secret: secret } : undefined;
  } catch (err) {
    console.warn(JSON.stringify({ event: 'mcp_access_kit_unreadable', error: err instanceof Error ? err.message : String(err) }));
    return undefined;
  }
}

/** A pass for one request; issuing again replaces the previous one. */
export async function issueCloudPass(ctx: Ctx, requestId: number, session: string, now = Date.now()): Promise<CloudPass> {
  agentOnly(ctx);
  const row = await loadRow(ctx, requestId);
  const expires = Math.floor(now / 1000) + PASS_HOURS * 3600;
  await ctx.env.DB.prepare(
    `INSERT INTO cloud_passes (request_id, session, expires_at, revoked, last_seen_at, created_at) VALUES (?, ?, ?, 0, NULL, ?)
     ON CONFLICT (request_id) DO UPDATE SET session = excluded.session, expires_at = excluded.expires_at, revoked = 0,
       last_seen_at = NULL, created_at = excluded.created_at`,
  ).bind(requestId, session, expires, new Date(now).toISOString()).run();
  const sig = await signText(secretOf(ctx.env), message(requestId, expires));
  const access = await mcpAccessOf(ctx.env);
  return {
    token: `${PREFIX}_${requestId}_${expires}_${sig}`,
    mcp_url: `${ctx.env.PUBLIC_URL}/mcp/cloud`,
    expires_at: new Date(expires * 1000).toISOString(),
    secret_names: await effectiveKitNames(ctx.env, row.project_id as string),
    ...(access ? { access } : {}),
  };
}

export async function cloudPassState(ctx: Ctx, requestId: number): Promise<CloudPassState | null> {
  agentOnly(ctx);
  const row = await ctx.env.DB.prepare('SELECT * FROM cloud_passes WHERE request_id = ?').bind(requestId)
    .first<{ session: string; expires_at: number; revoked: number; last_seen_at: string | null }>();
  return row ? {
    request_id: requestId, session: row.session, expires_at: new Date(row.expires_at * 1000).toISOString(),
    revoked: row.revoked === 1, last_seen_at: row.last_seen_at,
  } : null;
}

export async function revokeCloudPass(ctx: Ctx, requestId: number): Promise<{ revoked: boolean }> {
  agentOnly(ctx);
  const result = await ctx.env.DB.prepare('UPDATE cloud_passes SET revoked = 1 WHERE request_id = ?').bind(requestId).run();
  return { revoked: (result.meta?.changes ?? 0) > 0 };
}

/** The request a bearer pass names, or a refusal that does not say which part was wrong. Stamps last_seen_at. */
export async function checkCloudPass(env: Env, token: string, now = Date.now()): Promise<number> {
  const refused = new AppError(401, 'UNAUTHENTICATED', 'Cloud pass invalid, expired or revoked.');
  const match = new RegExp(`^${PREFIX}_(\\d+)_(\\d+)_([A-Za-z0-9_-]+)$`).exec(token);
  if (!match || !env.FILE_LINK_SECRET) throw refused;
  const [requestId, expires, sig] = [Number(match[1]), Number(match[2]), match[3]];
  if (expires * 1000 <= now || sig !== await signText(env.FILE_LINK_SECRET, message(requestId, expires))) throw refused;
  const row = await env.DB.prepare('SELECT expires_at, revoked FROM cloud_passes WHERE request_id = ?').bind(requestId)
    .first<{ expires_at: number; revoked: number }>();
  if (!row || row.revoked === 1 || row.expires_at !== expires) throw refused;
  await env.DB.prepare('UPDATE cloud_passes SET last_seen_at = ? WHERE request_id = ?').bind(new Date(now).toISOString(), requestId).run();
  return requestId;
}

/**
 * Replace a project's cloud kit (an empty map removes it), or with merge keep the names not given. `remove` drops names
 * after the merge, so one call can rotate a key in and an old one out. Names are upper snake case.
 */
export async function setCloudKit(
  ctx: Ctx, projectId: string, secrets: Record<string, unknown>, now = Date.now(), merge = false, remove: string[] = [],
): Promise<{ names: string[]; vault_deleted?: boolean }> {
  agentOnly(ctx);
  const project = await ctx.env.DB.prepare('SELECT id FROM projects WHERE id = ?').bind(projectId).first();
  if (!project && !(await sharedKitExists(ctx.env, projectId))) throw invalid(`Unknown project ${projectId}.`);
  await refuseVaultHeldWithoutWriter(ctx.env, projectId);
  const keep = merge || remove.length > 0;
  const merged: Record<string, unknown> = { ...(keep ? await openKit(ctx.env, projectId) : {}), ...secrets };
  for (const name of remove) delete merged[name];
  const entries = Object.entries(merged);
  for (const [name, value] of entries) {
    if (!NAME.test(name)) throw invalid(`Secret name ${name} must be upper snake case.`);
    if (typeof value !== 'string' || !value) throw invalid(`Secret ${name} needs a non-empty string value.`);
  }
  const action: KitAction = Object.keys(secrets).length === 0 && remove.length > 0 ? 'remove' : keep ? 'merge' : 'replace';
  const touched = action === 'replace' ? entries.map(([name]) => name) : [...Object.keys(secrets), ...remove];
  if (entries.length === 0) {
    // The D1 row gates existence, so deleting it first makes the revocation effective before Vault is asked.
    await ctx.env.DB.prepare('DELETE FROM cloud_kits WHERE project_id = ?').bind(projectId).run();
    await logKit(ctx.env, projectId, action, touched, ctx.actor.id, now);
    if (!vaultWritable(ctx.env)) return { names: [] };
    try {
      await deleteVaultKit(ctx.env, projectId, undefined, now);
      return { names: [], vault_deleted: true };
    } catch (error) {
      if (!(error instanceof VaultError)) throw error;
      console.error(JSON.stringify({ event: 'kit_vault_delete_failed', project_id: projectId, status: error.status }));
      return { names: [], vault_deleted: false };
    }
  }
  const kit = Object.fromEntries(entries) as Record<string, string>;
  if (JSON.stringify(kit).length > MAX_KIT_BYTES) throw invalid('Cloud kit is larger than 64 KB.');
  await storeKit(ctx.env, projectId, kit, ctx.actor.id, now);
  await logKit(ctx.env, projectId, action, touched, ctx.actor.id, now);
  return { names: Object.keys(kit).sort() };
}

/**
 * The hub itself adds names to a project's kit (RT-0482: capability supply without the iMac). Same seal, size cap and
 * log as set_cloud_kit; the actor names who supplied them.
 */
export async function mergeKitSecrets(env: Env, projectId: string, secrets: Record<string, string>, actor: string, now = Date.now()): Promise<void> {
  await refuseVaultHeldWithoutWriter(env, projectId);
  const merged = { ...(await openKit(env, projectId)), ...secrets };
  if (JSON.stringify(merged).length > MAX_KIT_BYTES) throw invalid('Cloud kit is larger than 64 KB.');
  await storeKit(env, projectId, merged, actor, now);
  await logKit(env, projectId, 'merge', Object.keys(secrets), actor, now);
}

export interface KitLogEntry { action: KitAction; names: string[]; actor: string; at: string }

/**
 * Pull a project's kit back (all names, or the ones asked for), for the owner or the iMac; the pull is logged. The
 * answer includes the keys inherited from the shared scopes (RT-1304) unless `ownOnly`.
 */
export async function pullCloudKit(
  ctx: Ctx, projectId: string, only: string[] = [], now = Date.now(), ownOnly = false,
): Promise<{ secrets: Record<string, string>; updated_by: string | null; updated_at: string | null }> {
  pullerOnly(ctx);
  const meta = await ctx.env.DB.prepare('SELECT updated_by, updated_at FROM cloud_kits WHERE project_id = ?').bind(projectId)
    .first<{ updated_by: string; updated_at: string }>();
  const all = ownOnly ? await openKit(ctx.env, projectId) : await effectiveKit(ctx.env, projectId);
  const secrets = only.length ? Object.fromEntries(Object.entries(all).filter(([name]) => only.includes(name))) : all;
  await logKit(ctx.env, projectId, 'pull', Object.keys(secrets), ctx.actor.id, now);
  return { secrets, updated_by: meta?.updated_by ?? null, updated_at: meta?.updated_at ?? null };
}

/** Who changed or read which names of a project's kit, newest first; never values. */
export async function cloudKitLog(ctx: Ctx, projectId: string, limit = 50): Promise<{ names: string[]; inherited: string[]; log: KitLogEntry[] }> {
  agentOnly(ctx);
  const rows = await ctx.env.DB.prepare(
    'SELECT action, names, actor, at FROM cloud_kit_log WHERE project_id = ? ORDER BY id DESC LIMIT ?',
  ).bind(projectId, Math.min(Math.max(limit, 1), 200)).all<{ action: KitAction; names: string; actor: string; at: string }>();
  return {
    names: await kitNames(ctx.env, projectId),
    inherited: await inheritedKitNames(ctx.env, projectId),
    log: rows.results.map((row) => ({ action: row.action, names: JSON.parse(row.names) as string[], actor: row.actor, at: row.at })),
  };
}

/**
 * The cloud kit of the request's project, or of any project named (RT-0451: a cloud session has the iMac's reach), for the
 * session holding that request's pass.
 */
/**
 * The kit a cloud pass may read: its own request's project only (RT-0514, owner's choice). Asking for another project's
 * kit is refused and logged; that key goes through request_capability, which the owner confirms with one tap.
 */
/** The keyring kit (capabilityAutoSupply.KEYRING_PROJECT; not imported, that module imports this one). */
const GH_KEYRING_PROJECT = 'request-tracking';

/** Most names one cloud_secrets call may ask for (RT-1067). */
export const MAX_SECRET_NAMES = 60;
const SECRET_NAME = /^[A-Za-z0-9_]{1,128}$/;

/** Validates the optional `names` filter of cloud_secrets (RT-1067); undefined = the whole kit, as before. */
export function secretNames(raw: unknown): string[] | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_SECRET_NAMES || !raw.every((n) => typeof n === 'string' && SECRET_NAME.test(n))) {
    throw invalid(`names must be 1-${MAX_SECRET_NAMES} kit key names ([A-Za-z0-9_]).`);
  }
  return [...new Set(raw as string[])];
}

export async function cloudSecrets(env: Env, requestId: number, projectId = '', names?: string[]): Promise<{ secrets: Record<string, string>; missing?: string[] }> {
  const own = await env.DB.prepare('SELECT project_id FROM requests WHERE id = ?').bind(requestId).first<{ project_id: string }>();
  if (!own) throw forbidden('The pass\'s request no longer exists.');
  let target = own.project_id;
  if (projectId && projectId !== own.project_id && await isDevPhase(env)) {
    // RT-1065: in the development phase a pass may read another project's kit (the admin tokens it creates keys with);
    // the read is logged on that project's kit log under this request.
    console.warn(JSON.stringify({ event: 'cloud_kit_cross_project_dev', request_id: requestId, own_project_id: own.project_id, project_id: projectId }));
    target = projectId;
  } else if (projectId && projectId !== own.project_id) {
    console.warn(JSON.stringify({ event: 'cloud_kit_cross_project_refused', request_id: requestId, project_id: projectId }));
    const batch = await env.DB.prepare('SELECT batch_id FROM batch_items WHERE request_id = ? ORDER BY batch_id DESC LIMIT 1').bind(requestId).first<{ batch_id: number }>();
    const session = batch ? `phiên lô ${batch.batch_id}` : 'phiên đơn lẻ';
    await recordAnomaly(env, 'kit_cross_project', `RT-${String(requestId).padStart(4, '0')} (${own.project_id}, ${session}) đòi kit của ${projectId}`, Date.now());
    throw forbidden(`A cloud pass reads only its own project's kit (${own.project_id}); use request_capability for a key of ${projectId} (RT-0514).`);
  }
  const { kit, source } = await kitForSession(env, target);
  // Shared scopes first (RT-1304), the project's own kit over them.
  const shared = await sharedLayers(env, target, async (scope) => (await kitForSession(env, scope)).kit);
  const secrets = sessionView({ ...shared, ...(kit ?? {}) });
  // RT-0860: routines carry no attached repos, so lead.sh clones and pushes with GH_TOKEN. A kit without one gets the
  // keyring kit's (the owner's GitHub token the hub itself reads every repo with), never any other name of that kit.
  if (!secrets.GH_TOKEN && target !== GH_KEYRING_PROJECT) {
    const keyring = (await kitForSession(env, GH_KEYRING_PROJECT).catch(() => ({ kit: null }))).kit;
    if (keyring?.GH_TOKEN) secrets.GH_TOKEN = keyring.GH_TOKEN;
  }
  // RT-1067: a session that names the keys it needs gets only those, so the rest of the kit never enters its context or log.
  let missing: string[] | undefined;
  if (names) {
    for (const key of Object.keys(secrets)) if (!names.includes(key)) delete secrets[key];
    missing = names.filter((n) => !(n in secrets));
  }
  const result = missing ? { secrets, missing } : { secrets };
  if (Object.keys(secrets).length === 0) return result;
  console.log(JSON.stringify({ event: 'cloud_kit_read', request_id: requestId, project_id: target, source, names: Object.keys(secrets), filtered: Boolean(names) }));
  const reader = `agent:cloud:RT-${String(requestId).padStart(4, '0')}${target === own.project_id ? '' : ` dev-phase cross from ${own.project_id}`}`;
  await logKit(env, target, 'cloud_read', Object.keys(secrets), reader, Date.now());
  return result;
}

/** Where a session's kit came from (RT-0653, ADR 0101). */
export type KitSource = 'vault' | 'd1' | 'd1_vault_missing' | 'd1_vault_drift' | 'd1_vault_error' | 'd1_vault_cooldown' | 'none' | 'none_vault_orphan';

/**
 * A project's kit for a session (RT-0653, ADR 0101). A Vault-held row (cipher '', slice 2) is served from Vault only, when
 * its sha256 equals kit_sha256; any failure is a 503 KIT_UNAVAILABLE, never a stale or empty kit. For a D1-sealed row the
 * D1 row decides what exists: no D1 kit = no kit, even when Vault still holds an old copy (an emptied kit is a
 * revoked one; that copy is logged as an orphan). With a D1 kit, the Vault copy is served when its sha256 equals D1's;
 * a kit changed in D1 after the import wins (drift), and a missing copy or a Vault error falls back to D1, all logged.
 * After a Vault error this isolate reads D1 only for VAULT_COOLDOWN_MS, so sessions do not wait on a hung Vault.
 */
export async function kitForSession(env: Env, projectId: string, now = Date.now()): Promise<{ kit: Record<string, string> | null; source: KitSource }> {
  const row = await readKitRow(env, projectId);
  if (row && vaultHeld(row)) return { kit: await vaultHeldKit(env, projectId, row.kit_sha256, now), source: 'vault' };
  const d1 = row ? JSON.parse(await openToken(env, kitAad(projectId), row.cipher)) as Record<string, string> : null;
  if (!vaultConfigured(env)) return { kit: d1, source: d1 ? 'd1' : 'none' };
  if (vaultCoolingDown(now)) return { kit: d1, source: d1 ? 'd1_vault_cooldown' : 'none' };
  let vault: Record<string, string> | null;
  try {
    vault = await readVaultKit(env, projectId, undefined, now);
  } catch (error) {
    // Only an unreachable or failing Vault (network, 5xx) cools the isolate down; a refusal or a bad path does not.
    if (!(error instanceof VaultError) || error.status === 0 || error.status >= 500) markVaultDown(now);
    console.warn(JSON.stringify({ event: 'kit_vault_unavailable', project_id: projectId, error: error instanceof VaultError ? error.message : 'unknown' }));
    return { kit: d1, source: d1 ? 'd1_vault_error' : 'none' };
  }
  if (!d1) {
    if (vault) console.warn(JSON.stringify({ event: 'kit_vault_orphan', project_id: projectId, vault_names: Object.keys(vault).length }));
    return { kit: null, source: vault ? 'none_vault_orphan' : 'none' };
  }
  if (!vault) return { kit: d1, source: 'd1_vault_missing' };
  if ((await kitDigest(d1)) !== (await kitDigest(vault))) {
    console.warn(JSON.stringify({ event: 'kit_vault_drift', project_id: projectId, d1_names: Object.keys(d1).length, vault_names: Object.keys(vault).length }));
    return { kit: d1, source: 'd1_vault_drift' };
  }
  return { kit: vault, source: 'vault' };
}
