import { AppError, forbidden, invalid, type Env } from '../env';
import type { Ctx } from './context';

/**
 * Document-reading keys (RT-1684, ADR 0176). A project's backend calls POST /api/ai/document-read with a key bound to ONE
 * project: `drk_<id>_<64 hex>`. Only the SHA-256 of the full key is stored; the key is shown once, at mint. Each key has
 * a daily call limit and a per-hotel daily limit, counted with one UPSERT each (fixed windows, UTC day).
 */

const KEY_PATTERN = /^drk_([a-z0-9]{8})_([0-9a-f]{64})$/;
const KEY_ID = /^[a-z0-9]{8}$/;
const HOTEL = /^[A-Za-z0-9_.:-]{1,64}$/;
export const DEFAULT_DOC_LIMITS = { per_day: 500, per_hotel_day: 150 } as const;
const MAX_LIMIT = 20_000;

export interface DocReadKey {
  id: string; project_id: string; label: string; per_day: number; per_hotel_day: number;
  expires_at: string | null; revoked_at: string | null; created_by: string; created_at: string;
  last_used_at: string | null; calls_total: number;
}
const COLUMNS = 'id, project_id, label, per_day, per_hotel_day, expires_at, revoked_at, created_by, created_at, last_used_at, calls_total';

const hex = (bytes: Uint8Array): string => [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
const sha256 = async (text: string): Promise<string> =>
  hex(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))));

/** Minting and revoking spend the hub's AI budget for a project: the owner or the iMac only. */
const mayManage = (ctx: Ctx): boolean => ctx.actor.kind === 'owner' || ctx.actor.id === 'agent:imac';
function assertManage(ctx: Ctx): void {
  if (!mayManage(ctx)) throw forbidden('Only the owner or the iMac may manage document-reading keys.');
}

function limit(raw: unknown, name: string, fallback: number): number {
  if (raw === undefined || raw === null) return fallback;
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 1 || raw > MAX_LIMIT) throw invalid(`${name} must be an integer 1-${MAX_LIMIT}.`);
  return raw;
}

export interface DocMintInput { project_id?: unknown; label?: unknown; expires_days?: unknown; per_day?: unknown; per_hotel_day?: unknown }

export async function mintDocReadKey(ctx: Ctx, input: DocMintInput, now = Date.now()): Promise<{ key: string; key_id: string; record: DocReadKey }> {
  assertManage(ctx);
  const projectId = typeof input.project_id === 'string' ? input.project_id.trim() : '';
  const project = projectId ? await ctx.env.DB.prepare('SELECT id FROM projects WHERE id = ?').bind(projectId).first<{ id: string }>() : null;
  if (!project) throw invalid('project_id must be an existing project id.');
  const label = typeof input.label === 'string' ? input.label.trim() : '';
  if (label.length < 2 || label.length > 60 || /[\u0000-\u001f]/.test(label)) throw invalid('label: 2-60 characters (who or what holds the key).');
  let expiresAt: string | null = null;
  if (input.expires_days !== undefined && input.expires_days !== null) {
    const days = input.expires_days;
    if (typeof days !== 'number' || !Number.isInteger(days) || days < 1 || days > 730) throw invalid('expires_days must be an integer 1-730.');
    expiresAt = new Date(now + days * 86_400_000).toISOString();
  }
  const perDay = limit(input.per_day, 'per_day', DEFAULT_DOC_LIMITS.per_day);
  const perHotel = limit(input.per_hotel_day, 'per_hotel_day', DEFAULT_DOC_LIMITS.per_hotel_day);
  const id = hex(crypto.getRandomValues(new Uint8Array(4)));
  const key = `drk_${id}_${hex(crypto.getRandomValues(new Uint8Array(32)))}`;
  const at = new Date(now).toISOString();
  await ctx.env.DB.prepare(
    `INSERT INTO doc_read_keys (id, project_id, label, key_hash, per_day, per_hotel_day, expires_at, created_by, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).bind(id, projectId, label, await sha256(key), perDay, perHotel, expiresAt, ctx.actor.id, at).run();
  return {
    key, key_id: id,
    record: { id, project_id: projectId, label, per_day: perDay, per_hotel_day: perHotel, expires_at: expiresAt, revoked_at: null, created_by: ctx.actor.id, created_at: at, last_used_at: null, calls_total: 0 },
  };
}

export async function revokeDocReadKey(ctx: Ctx, keyId: unknown, now = Date.now()): Promise<DocReadKey> {
  assertManage(ctx);
  if (typeof keyId !== 'string' || !KEY_ID.test(keyId)) throw invalid('key_id must be the 8-character key id.');
  await ctx.env.DB.prepare('UPDATE doc_read_keys SET revoked_at = COALESCE(revoked_at, ?) WHERE id = ?').bind(new Date(now).toISOString(), keyId).run();
  const row = await ctx.env.DB.prepare(`SELECT ${COLUMNS} FROM doc_read_keys WHERE id = ?`).bind(keyId).first<DocReadKey>();
  if (!row) throw new AppError(404, 'NOT_FOUND', `No document-reading key ${keyId}.`);
  return row;
}

/** Keys without secrets, with today's use and the month's cost per project. */
export async function listDocReadKeys(ctx: Ctx, projectId?: string, now = Date.now()): Promise<Array<DocReadKey & { calls_today: number; cost_usd_month: number }>> {
  assertManage(ctx);
  const day = `d:${new Date(now).toISOString().slice(0, 10)}`;
  const month = `${new Date(now).toISOString().slice(0, 7)}-01T00:00:00.000Z`;
  const { results } = await ctx.env.DB.prepare(
    `SELECT ${COLUMNS.split(', ').map((c) => `k.${c}`).join(', ')}, COALESCE(r.count, 0) AS calls_today,
            COALESCE((SELECT SUM(cost_usd) FROM doc_read_usage u WHERE u.key_id = k.id AND u.created_at >= ?), 0) AS cost_usd_month
     FROM doc_read_keys k LEFT JOIN doc_read_rate r ON r.key_id = k.id AND r.bucket = ?
     ${projectId ? 'WHERE k.project_id = ?' : ''} ORDER BY k.created_at DESC LIMIT 200`,
  ).bind(...(projectId ? [month, day, projectId] : [month, day])).all<DocReadKey & { calls_today: number; cost_usd_month: number }>();
  return results;
}

export class DocAuthError extends Error {
  constructor(readonly reason: 'missing' | 'unknown' | 'revoked' | 'expired') { super('Unauthorized'); }
}

/** Looks the key up by its hash; unknown, revoked or expired keys are refused without saying which to the caller. */
export async function verifyDocReadKey(env: Env, token: string, now = Date.now()): Promise<DocReadKey> {
  if (!token) throw new DocAuthError('missing');
  if (!KEY_PATTERN.test(token)) throw new DocAuthError('unknown');
  const row = await env.DB.prepare(`SELECT ${COLUMNS} FROM doc_read_keys WHERE key_hash = ?`).bind(await sha256(token)).first<DocReadKey>();
  if (!row) throw new DocAuthError('unknown');
  if (row.revoked_at) throw new DocAuthError('revoked');
  if (row.expires_at && Date.parse(row.expires_at) <= now) throw new DocAuthError('expired');
  return row;
}

export interface DocQuotaRefusal { window: 'day' | 'hotel_day'; limit: number; retry_after: number }

export const cleanHotel = (raw: unknown): string => {
  if (raw === undefined || raw === null || raw === '') return '';
  if (typeof raw !== 'string' || !HOTEL.test(raw)) throw invalid('hotel must be 1-64 characters of letters, digits, _ . : -.');
  return raw;
};

async function bump(env: Env, keyId: string, bucket: string): Promise<number> {
  const row = await env.DB.prepare(
    `INSERT INTO doc_read_rate (key_id, bucket, count) VALUES (?, ?, 1)
     ON CONFLICT (key_id, bucket) DO UPDATE SET count = count + 1 RETURNING count`,
  ).bind(keyId, bucket).first<{ count: number }>();
  if (!row) throw new Error('doc_read_rate upsert returned no row');
  return row.count;
}

/** Counts one call against the key's day and the hotel's day; returns the refusal when a window is full. */
export async function countDocCall(env: Env, key: DocReadKey, hotel: string, now = Date.now()): Promise<DocQuotaRefusal | null> {
  const iso = new Date(now).toISOString();
  const day = iso.slice(0, 10);
  const toDay = Math.max(Math.ceil((Date.parse(`${day}T00:00:00.000Z`) + 86_400_000 - now) / 1000), 1);
  const dayCount = await bump(env, key.id, `d:${day}`);
  if (dayCount === 1) await env.DB.prepare('DELETE FROM doc_read_rate WHERE key_id = ? AND bucket NOT LIKE ?').bind(key.id, `%:${day}%`).run();
  if (dayCount > key.per_day) return { window: 'day', limit: key.per_day, retry_after: toDay };
  if (hotel && (await bump(env, key.id, `h:${day}:${hotel}`)) > key.per_hotel_day) return { window: 'hotel_day', limit: key.per_hotel_day, retry_after: toDay };
  await env.DB.prepare('UPDATE doc_read_keys SET last_used_at = ?, calls_total = calls_total + 1 WHERE id = ?').bind(iso, key.id).run();
  return null;
}
