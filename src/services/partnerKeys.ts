import { AppError, forbidden, invalid, type Actor, type Env } from '../env';
import { isStaff, type Ctx } from './context';
import { requireOrg } from './orgs';

/**
 * Partner agent keys (RT-0523, ADR 0085). A partner organisation's own AI agent calls `/mcp/partner` with a key bound to
 * ONE organisation: `pak_<id>_<64 hex>` (32 random bytes). Only the SHA-256 of the full key is stored and the key is
 * shown once, at mint. Every call runs as a partner Actor of that organisation, so the services' org scoping applies.
 * Each key has fixed-window limits (calls per hour, calls per day, creations per day) counted with one UPSERT each.
 */

export const KEY_PATTERN = /^pak_([a-z0-9]{8})_([0-9a-f]{64})$/;
const KEY_ID = /^[a-z0-9]{8}$/;
export const DEFAULT_LIMITS = { per_hour: 120, per_day: 1000, creates_per_day: 30 } as const;
export const MAX_LIMITS = { per_hour: 3600, per_day: 50_000, creates_per_day: 1000 } as const;
type Limits = { per_hour: number; per_day: number; creates_per_day: number };

export interface PartnerKey {
  id: string; org: string; label: string; per_hour: number; per_day: number; creates_per_day: number;
  expires_at: string | null; revoked_at: string | null; created_by: string; created_at: string;
  last_used_at: string | null; calls_total: number;
}

const hex = (bytes: Uint8Array): string => [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
const sha256 = async (text: string): Promise<string> =>
  hex(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))));

/** Minting and revoking widen or cut a partner's access: the owner or the iMac only, like kit keys (RT-0479). */
const ownerOrImac = (ctx: Ctx): boolean => ctx.actor.kind === 'owner' || ctx.actor.id === 'agent:imac';
const CLOUD_AGENT_ID = 'agent:cloud';
/**
 * RT-0593 (grant for RT-0523's live check): a cloud session may mint only a one-day verification key for the owner's own
 * organisation, which sees no partner's data, and may revoke any key (cutting access is always safe). Every other mint
 * stays with the owner or the iMac.
 */
export const VERIFY_ORG = 'sr';
function assertMayMint(ctx: Ctx, org: string, expiresDays: unknown): void {
  if (ownerOrImac(ctx)) return;
  if (ctx.actor.id === CLOUD_AGENT_ID && org === VERIFY_ORG && expiresDays === 1) return;
  throw forbidden(`Only the owner or the iMac may mint partner agent keys; a cloud session may mint only a one-day key for "${VERIFY_ORG}" (expires_days 1).`);
}
function assertMayRevoke(ctx: Ctx): void {
  if (!ownerOrImac(ctx) && ctx.actor.id !== CLOUD_AGENT_ID) throw forbidden('Only the owner, the iMac or a cloud session may revoke partner agent keys.');
}
const staffOnly = (ctx: Ctx): void => {
  if (!isStaff(ctx) || ctx.actor.scope !== undefined) throw forbidden();
};

const KEY_COLUMNS = 'id, org, label, per_hour, per_day, creates_per_day, expires_at, revoked_at, created_by, created_at, last_used_at, calls_total';

function limitOf(raw: unknown, key: keyof Limits): number {
  if (raw === undefined || raw === null) return DEFAULT_LIMITS[key];
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 1 || raw > MAX_LIMITS[key]) {
    throw invalid(`limits.${key} must be an integer 1-${MAX_LIMITS[key]}.`);
  }
  return raw;
}

export interface MintInput { org?: unknown; label?: unknown; expires_days?: unknown; limits?: unknown }

/** Mint a key for one organisation; the returned key is never shown again. */
export async function mintPartnerKey(ctx: Ctx, input: MintInput, now = Date.now()): Promise<{ key: string; key_id: string; record: PartnerKey }> {
  // Permission first, on the normalised id, so a caller who may not mint learns nothing about which orgs exist.
  assertMayMint(ctx, typeof input.org === 'string' ? input.org.trim().toLowerCase() : '', input.expires_days);
  const org = await requireOrg(ctx, typeof input.org === 'string' ? input.org : undefined);
  const cloudMint = !ownerOrImac(ctx);
  const label = typeof input.label === 'string' ? input.label.trim() : '';
  if (label.length < 2 || label.length > 60 || /[\u0000-\u001f]/.test(label)) throw invalid('label: 2-60 characters (who or what holds the key).');
  let expiresAt: string | null = null;
  if (input.expires_days !== undefined && input.expires_days !== null) {
    const days = input.expires_days;
    if (typeof days !== 'number' || !Number.isInteger(days) || days < 1 || days > 730) throw invalid('expires_days must be an integer 1-730.');
    expiresAt = new Date(now + days * 86_400_000).toISOString();
  }
  // A cloud verification key keeps the default limits (RT-0593 review).
  const rawLimits = (cloudMint ? {} : input.limits ?? {}) as Record<string, unknown>;
  if (typeof rawLimits !== 'object' || Array.isArray(rawLimits)) throw invalid('limits must be an object.');
  const limits: Limits = {
    per_hour: limitOf(rawLimits.per_hour, 'per_hour'),
    per_day: limitOf(rawLimits.per_day, 'per_day'),
    creates_per_day: limitOf(rawLimits.creates_per_day, 'creates_per_day'),
  };
  const id = hex(crypto.getRandomValues(new Uint8Array(4)));
  const key = `pak_${id}_${hex(crypto.getRandomValues(new Uint8Array(32)))}`;
  const at = new Date(now).toISOString();
  await ctx.env.DB.prepare(
    `INSERT INTO partner_agent_keys (id, org, label, key_hash, per_hour, per_day, creates_per_day, expires_at, created_by, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).bind(id, org, label, await sha256(key), limits.per_hour, limits.per_day, limits.creates_per_day, expiresAt, ctx.actor.id, at).run();
  return {
    key, key_id: id,
    record: { id, org, label, ...limits, expires_at: expiresAt, revoked_at: null, created_by: ctx.actor.id, created_at: at, last_used_at: null, calls_total: 0 },
  };
}

/**
 * RT-0585: the inspection console's gateway probe (src/mcp/inspectPartner.ts) checks /mcp/partner with a key of its own.
 * The key is for the owner's organisation only (it sees no partner's data), keeps the default limits, lives ten minutes
 * and is revoked by the probe as soon as it is done; at most PROBE_DAILY_MAX are minted per UTC day. The key never
 * leaves the Worker.
 */
export const PROBE_CREATED_BY = 'inspect:probe';
export const PROBE_DAILY_MAX = 20;
const PROBE_TTL_MS = 10 * 60_000;

export async function mintProbeKey(env: Env, now = Date.now()): Promise<{ key: string; key_id: string }> {
  const day = `${new Date(now).toISOString().slice(0, 10)}T00:00:00.000Z`;
  const id = hex(crypto.getRandomValues(new Uint8Array(4)));
  const key = `pak_${id}_${hex(crypto.getRandomValues(new Uint8Array(32)))}`;
  // Count and insert in one statement, so concurrent probes cannot pass the daily cap.
  const inserted = await env.DB.prepare(
    `INSERT INTO partner_agent_keys (id, org, label, key_hash, per_hour, per_day, creates_per_day, expires_at, created_by, created_at)
     SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
      WHERE (SELECT COUNT(*) FROM partner_agent_keys WHERE created_by = ? AND created_at >= ?) < ?`,
  ).bind(
    id, VERIFY_ORG, 'inspect gateway probe', await sha256(key), DEFAULT_LIMITS.per_hour, DEFAULT_LIMITS.per_day, DEFAULT_LIMITS.creates_per_day,
    new Date(now + PROBE_TTL_MS).toISOString(), PROBE_CREATED_BY, new Date(now).toISOString(), PROBE_CREATED_BY, day, PROBE_DAILY_MAX,
  ).run();
  if (!inserted.meta.changes) {
    throw new AppError(429, 'RATE_LIMITED', `At most ${PROBE_DAILY_MAX} gateway probes per day; try again tomorrow (UTC).`);
  }
  return { key, key_id: id };
}

/** Revokes a probe key (and only a probe key). */
export async function revokeProbeKey(env: Env, keyId: string, now = Date.now()): Promise<void> {
  await env.DB.prepare('UPDATE partner_agent_keys SET revoked_at = COALESCE(revoked_at, ?) WHERE id = ? AND created_by = ?')
    .bind(new Date(now).toISOString(), keyId, PROBE_CREATED_BY).run();
}

/** Keys without secrets, with their use (last_used_at, calls_total, calls_today). */
export async function listPartnerKeys(ctx: Ctx, org?: string, now = Date.now()): Promise<Array<PartnerKey & { calls_today: number }>> {
  staffOnly(ctx);
  const day = `d:${new Date(now).toISOString().slice(0, 10)}`;
  const { results } = await ctx.env.DB.prepare(
    `SELECT ${KEY_COLUMNS.split(', ').map((c) => `k.${c}`).join(', ')}, COALESCE(r.count, 0) AS calls_today
     FROM partner_agent_keys k LEFT JOIN partner_agent_rate r ON r.key_id = k.id AND r.bucket = ?
     ${org ? 'WHERE k.org = ?' : ''} ORDER BY k.created_at DESC LIMIT 200`,
  ).bind(...(org ? [day, org] : [day])).all<PartnerKey & { calls_today: number }>();
  return results;
}

export async function revokePartnerKey(ctx: Ctx, keyId: unknown, now = Date.now()): Promise<PartnerKey> {
  assertMayRevoke(ctx);
  if (typeof keyId !== 'string' || !KEY_ID.test(keyId)) throw invalid('key_id must be the 8-character key id.');
  const at = new Date(now).toISOString();
  await ctx.env.DB.prepare('UPDATE partner_agent_keys SET revoked_at = COALESCE(revoked_at, ?) WHERE id = ?').bind(at, keyId).run();
  const row = await ctx.env.DB.prepare(`SELECT ${KEY_COLUMNS} FROM partner_agent_keys WHERE id = ?`).bind(keyId).first<PartnerKey>();
  if (!row) throw new AppError(404, 'NOT_FOUND', `No partner agent key ${keyId}.`);
  return row;
}

export interface AuditRow { id: number; key_id: string; org: string; tool: string; request_id: number | null; outcome: string; error: string; created_at: string }

export async function partnerAudit(ctx: Ctx, filter: { org?: string; key_id?: string; limit?: unknown }): Promise<AuditRow[]> {
  staffOnly(ctx);
  const limit = typeof filter.limit === 'number' && Number.isInteger(filter.limit) ? Math.min(Math.max(filter.limit, 1), 500) : 100;
  const where: string[] = [];
  const binds: unknown[] = [];
  if (filter.org) { where.push('org = ?'); binds.push(filter.org); }
  if (filter.key_id) { where.push('key_id = ?'); binds.push(filter.key_id); }
  const { results } = await ctx.env.DB.prepare(
    `SELECT * FROM partner_agent_audit ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY id DESC LIMIT ?`,
  ).bind(...binds, limit).all<AuditRow>();
  return results;
}

// ---------- the door ----------

export interface VerifiedKey { key: PartnerKey; actor: Actor }

/** A refused key. `known` is set when the key exists (revoked or expired), so the refusal can be audited against it. */
export class PartnerAuthError extends Error {
  constructor(readonly reason: 'missing' | 'unknown' | 'revoked' | 'expired', readonly known?: PartnerKey) {
    super('Unauthorized');
  }
}

/** Looks the key up by its hash; unknown, revoked or expired keys are refused without saying which. */
export async function verifyPartnerKey(env: Env, token: string, now = Date.now()): Promise<VerifiedKey> {
  if (!token) throw new PartnerAuthError('missing');
  if (!KEY_PATTERN.test(token)) throw new PartnerAuthError('unknown');
  const row = await env.DB.prepare(
    `SELECT ${KEY_COLUMNS.split(', ').map((c) => `k.${c}`).join(', ')}, COALESCE(o.name, k.org) AS org_name
     FROM partner_agent_keys k LEFT JOIN orgs o ON o.id = k.org WHERE k.key_hash = ?`,
  ).bind(await sha256(token)).first<PartnerKey & { org_name: string }>();
  if (!row) throw new PartnerAuthError('unknown');
  if (row.revoked_at) throw new PartnerAuthError('revoked', row);
  if (row.expires_at && Date.parse(row.expires_at) <= now) throw new PartnerAuthError('expired', row);
  const { org_name: orgName, ...key } = row;
  return {
    key,
    actor: { kind: 'partner', id: `partner-agent:${key.id}`, name: `Agent ${orgName}`, source: 'mcp', org: key.org },
  };
}

export interface RateRefusal { window: 'hour' | 'day' | 'creates'; limit: number; retry_after: number }

async function bump(env: Env, keyId: string, bucket: string): Promise<number> {
  const row = await env.DB.prepare(
    `INSERT INTO partner_agent_rate (key_id, bucket, count) VALUES (?, ?, 1)
     ON CONFLICT (key_id, bucket) DO UPDATE SET count = count + 1 RETURNING count`,
  ).bind(keyId, bucket).first<{ count: number }>();
  if (!row) throw new Error('partner_agent_rate upsert returned no row');
  return row.count;
}

/**
 * Counts one call against the key's windows (and one creation when `creates`); returns the refusal when a window is full.
 * Each window is one atomic UPSERT ... RETURNING. A refused call still counts in the window it hit, so hammering a full
 * window never opens it early. The first call of a new day drops the key's older buckets.
 */
export async function countCall(env: Env, key: PartnerKey, creates: boolean, now = Date.now()): Promise<RateRefusal | null> {
  const iso = new Date(now).toISOString();
  const hour = `h:${iso.slice(0, 13)}`;
  const day = `d:${iso.slice(0, 10)}`;
  const createDay = `c:${iso.slice(0, 10)}`;
  const toHour = Math.ceil((Date.parse(`${iso.slice(0, 13)}:00:00.000Z`) + 3_600_000 - now) / 1000);
  const toDay = Math.ceil((Date.parse(`${iso.slice(0, 10)}T00:00:00.000Z`) + 86_400_000 - now) / 1000);
  const hourCount = await bump(env, key.id, hour);
  if (hourCount > key.per_hour) return { window: 'hour', limit: key.per_hour, retry_after: Math.max(toHour, 1) };
  const dayCount = await bump(env, key.id, day);
  if (dayCount === 1) {
    await env.DB.prepare('DELETE FROM partner_agent_rate WHERE key_id = ? AND bucket NOT IN (?, ?, ?)').bind(key.id, hour, day, createDay).run();
  }
  if (dayCount > key.per_day) return { window: 'day', limit: key.per_day, retry_after: Math.max(toDay, 1) };
  if (creates && (await bump(env, key.id, createDay)) > key.creates_per_day) {
    return { window: 'creates', limit: key.creates_per_day, retry_after: Math.max(toDay, 1) };
  }
  await env.DB.prepare('UPDATE partner_agent_keys SET last_used_at = ?, calls_total = calls_total + 1 WHERE id = ?').bind(iso, key.id).run();
  return null;
}

/** One audit row: key, org, tool, request id and outcome; never the key or the call's free text. */
export async function auditCall(
  env: Env, row: { key_id: string; org: string; tool: string; request_id?: number | null; outcome: string; error?: string },
  now = Date.now(),
): Promise<void> {
  await env.DB.prepare(
    'INSERT INTO partner_agent_audit (key_id, org, tool, request_id, outcome, error, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
  ).bind(row.key_id, row.org, row.tool.slice(0, 64), row.request_id ?? null, row.outcome.slice(0, 40), (row.error ?? '').slice(0, 200), new Date(now).toISOString()).run();
}
