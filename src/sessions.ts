import { forbidden, invalid, nowIso, type Env } from './env';
import type { Ctx } from './services/context';

const COOKIE = 'rt_session';
const DAY_MS = 24 * 3600_000;
export const LOGIN_DAYS = 30;
export const DEVICE_DAYS = 365;
export const LINK_HOURS = 24;
/** last_seen_at is refreshed at most this often, so reads stay reads. */
const SEEN_EVERY_MS = 3600_000;

const hex = (bytes: ArrayBuffer | Uint8Array): string =>
  [...(bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes))].map((b) => b.toString(16).padStart(2, '0')).join('');

async function sha256(text: string): Promise<string> {
  return hex(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)));
}

const randomToken = (): string => hex(crypto.getRandomValues(new Uint8Array(32)));

function readCookie(request: Request): string | null {
  for (const part of (request.headers.get('Cookie') ?? '').split(';')) {
    const [name, ...rest] = part.trim().split('=');
    if (name === COOKIE) return rest.join('=') || null;
  }
  return null;
}

export const sessionCookie = (token: string, days: number): string =>
  `${COOKIE}=${token}; Path=/; Max-Age=${days * 86400}; HttpOnly; Secure; SameSite=Lax`;
export const clearedCookie = (): string => `${COOKIE}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax`;

export async function createSession(env: Env, email: string, kind: 'login' | 'device', label: string): Promise<string> {
  const token = randomToken();
  const now = Date.now();
  const days = kind === 'device' ? DEVICE_DAYS : LOGIN_DAYS;
  await env.DB.prepare(
    'INSERT INTO sessions (token_hash, email, kind, label, created_at, expires_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
  ).bind(await sha256(token), email, kind, label.slice(0, 80), new Date(now).toISOString(), new Date(now + days * DAY_MS).toISOString(), new Date(now).toISOString()).run();
  return token;
}

export interface SessionRef { id: number; email: string; scopeRequestId: number | null; scopeOrg: string | null; scopePages: boolean; scopeLibrary: boolean; scopeViews: boolean }

/** The live session carried by the request (its row id, e-mail and capture scope), or null. */
export async function sessionRef(env: Env, request: Request): Promise<SessionRef | null> {
  const token = readCookie(request);
  if (!token || !/^[0-9a-f]{64}$/.test(token)) return null;
  const now = nowIso();
  const row = await env.DB.prepare(
    'SELECT id, email, last_seen_at, scope_request_id, scope_org, scope_pages FROM sessions WHERE token_hash = ? AND revoked_at IS NULL AND expires_at > ?',
  ).bind(await sha256(token), now).first<{ id: number; email: string; last_seen_at: string; scope_request_id: number | null; scope_org: string | null; scope_pages: number | null }>();
  if (!row) return null;
  if (Date.parse(now) - Date.parse(row.last_seen_at) > SEEN_EVERY_MS) {
    await env.DB.prepare('UPDATE sessions SET last_seen_at = ? WHERE id = ?').bind(now, row.id).run();
  }
  return { id: row.id, email: row.email, scopeRequestId: row.scope_request_id ?? null, scopeOrg: row.scope_org ?? null, scopePages: row.scope_pages === 1 || row.scope_pages === 3, scopeLibrary: row.scope_pages === 2, scopeViews: row.scope_pages === 3 };
}

/** Minutes a capture session lives; it is revoked as soon as the shot is taken. */
export const CAPTURE_MINUTES = 3;

/**
 * A short read-only session of a test account, scoped to one request and its organisation (RT-0193). The token never
 * leaves the Worker: it goes straight into the headless browser that takes the shot. `pages` (RT-0284) also lets it read
 * the request list and a project's customer list, for shots of the new-request form and of the list; 'library'
 * (RT-0228) lets it read the project library of its organisation instead; 'views' (RT-0399) is the page scope plus saving
 * and deleting the test account's own saved views of the request list (scope_pages 3).
 */
export async function createCaptureSession(
  env: Env, email: string, requestId: number, org: string, label: string, pages: boolean | 'library' | 'views' = false,
): Promise<{ id: number; token: string }> {
  const token = randomToken();
  const now = Date.now();
  const row = await env.DB.prepare(
    `INSERT INTO sessions (token_hash, email, kind, label, created_at, expires_at, last_seen_at, scope_request_id, scope_org, scope_pages)
     VALUES (?, ?, 'login', ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
  ).bind(await sha256(token), email, label.slice(0, 80), new Date(now).toISOString(), new Date(now + CAPTURE_MINUTES * 60_000).toISOString(),
    new Date(now).toISOString(), requestId, org, pages === 'views' ? 3 : pages === 'library' ? 2 : pages ? 1 : 0).first<{ id: number }>();
  if (!row) throw new Error('capture session was not stored');
  return { id: row.id, token };
}

export async function revokeSession(env: Env, id: number): Promise<void> {
  await env.DB.prepare('UPDATE sessions SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL').bind(nowIso(), id).run();
}

/** E-mail of the live session carried by the request, or null. */
export async function sessionEmail(env: Env, request: Request): Promise<string | null> {
  return (await sessionRef(env, request))?.email ?? null;
}

export async function endSession(env: Env, request: Request): Promise<void> {
  const token = readCookie(request);
  if (!token) return;
  await env.DB.prepare('UPDATE sessions SET revoked_at = ? WHERE token_hash = ? AND revoked_at IS NULL')
    .bind(nowIso(), await sha256(token)).run();
}

/** Stores a one-time link code for `email` and returns the code (shown once, never stored in clear). */
export async function createDeviceLink(env: Env, email: string, label: string, next = ''): Promise<string> {
  const code = randomToken();
  const now = Date.now();
  await env.DB.prepare('INSERT INTO device_links (code_hash, email, label, created_at, expires_at, next) VALUES (?, ?, ?, ?, ?, ?)')
    .bind(await sha256(code), email, label, new Date(now).toISOString(), new Date(now + LINK_HOURS * 3600_000).toISOString(), next).run();
  return code;
}

/** Spends a link code (session token and landing path). The single UPDATE makes it one-time even when two browsers race. */
export async function redeemDeviceLink(env: Env, code: string): Promise<{ token: string; next: string } | null> {
  if (!/^[0-9a-f]{64}$/.test(code)) return null;
  const now = nowIso();
  const link = await env.DB.prepare(
    'UPDATE device_links SET used_at = ? WHERE code_hash = ? AND used_at IS NULL AND expires_at > ? RETURNING email, label, next',
  ).bind(now, await sha256(code), now).first<{ email: string; label: string; next: string | null }>();
  if (!link) return null;
  const user = await env.DB.prepare('SELECT active FROM users WHERE email = ?').bind(link.email).first<{ active: number }>();
  if (!user || user.active !== 1) return null;
  return { token: await createSession(env, link.email, 'device', link.label), next: link.next ?? '' };
}

export interface DeviceDto { id: number; email: string; kind: 'login' | 'device'; label: string; created_at: string; expires_at: string; last_seen_at: string }

export async function listDevices(ctx: Ctx): Promise<DeviceDto[]> {
  if (ctx.actor.kind !== 'owner') throw forbidden();
  const { results } = await ctx.env.DB.prepare(
    `SELECT id, email, kind, label, created_at, expires_at, last_seen_at FROM sessions
     WHERE revoked_at IS NULL AND expires_at > ? AND scope_request_id IS NULL ORDER BY kind, last_seen_at DESC`,
  ).bind(nowIso()).all<DeviceDto>();
  return results;
}

export async function revokeDevice(ctx: Ctx, id: number): Promise<DeviceDto[]> {
  if (ctx.actor.kind !== 'owner') throw forbidden();
  await ctx.env.DB.prepare('UPDATE sessions SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL').bind(nowIso(), id).run();
  return listDevices(ctx);
}

/** An owner makes a link for one of their own browsers; the link signs in as that owner. */
export async function ownerDeviceLink(ctx: Ctx, input: { label?: unknown }): Promise<{ url: string; expires_hours: number }> {
  if (ctx.actor.kind !== 'owner') throw forbidden();
  const label = typeof input.label === 'string' ? input.label.trim() : '';
  if (label.length < 2 || label.length > 80) throw invalid('Tên thiết bị cần 2–80 ký tự.', { label: '2–80 ký tự.' });
  const code = await createDeviceLink(ctx.env, ctx.actor.id, label);
  return { url: `${ctx.env.PUBLIC_URL}/device/${code}`, expires_hours: LINK_HOURS };
}
