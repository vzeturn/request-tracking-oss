import { AppError, forbidden, invalid, nowIso, type Env } from '../env';
import { requestCode } from '../shared';
import type { Ctx } from './context';

/**
 * Web Push from the Worker (RT-0366 L4), with WebCrypto only: the payload is encrypted for the browser with RFC 8291
 * (aes128gcm, RFC 8188) and the request to the push service is signed with a VAPID JWT (RFC 8292, ES256).
 * Keys come from env: VAPID_PUBLIC_KEY (base64url uncompressed P-256 point), VAPID_PRIVATE_KEY (JWK JSON or the
 * base64url private scalar d) and VAPID_SUBJECT (mailto: or https: contact of the operator).
 */

// ---------- encoding ----------
export function b64urlEncode(bytes: Uint8Array): string {
  let text = '';
  for (const byte of bytes) text += String.fromCharCode(byte);
  return btoa(text).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function b64urlDecode(value: string): Uint8Array {
  if (!/^[A-Za-z0-9_-]*={0,2}$/.test(value)) throw new Error('not base64url');
  const text = atob(value.replace(/=+$/, '').replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(value.replace(/=+$/, '').length / 4) * 4, '='));
  return Uint8Array.from(text, (c) => c.charCodeAt(0));
}

function concat(...parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const part of parts) { out.set(part, at); at += part.length; }
  return out;
}

const utf8 = (text: string): Uint8Array => new TextEncoder().encode(text);
const buf = (bytes: Uint8Array): Uint8Array<ArrayBuffer> => new Uint8Array(bytes);

/** JWK of a P-256 key from its 65-byte uncompressed public point, with the private scalar when given. */
function p256Jwk(publicPoint: Uint8Array, d?: string): JsonWebKey {
  if (publicPoint.length !== 65 || publicPoint[0] !== 4) throw new Error('P-256 public key must be a 65-byte uncompressed point');
  const jwk: JsonWebKey = { kty: 'EC', crv: 'P-256', x: b64urlEncode(publicPoint.slice(1, 33)), y: b64urlEncode(publicPoint.slice(33, 65)), ext: true };
  return d === undefined ? jwk : { ...jwk, d };
}

/** ECDH params: Workers and browsers read `public`; the workers-types declaration names it `$public`, so it is cast. */
const ecdh = (peer: CryptoKey) => ({ name: 'ECDH', public: peer }) as unknown as Parameters<SubtleCrypto['deriveBits']>[0];

async function hkdf(salt: Uint8Array, ikm: Uint8Array, info: Uint8Array, bytes: number): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey('raw', buf(ikm), 'HKDF', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt: buf(salt), info: buf(info) }, key, bytes * 8));
}

// ---------- RFC 8291 encryption ----------
export const RECORD_SIZE = 4096;
/** Room left for the payload in the one record we send: 4096 - 16 (tag) - 1 (delimiter), kept well under. */
export const MAX_PAYLOAD_BYTES = 3000;

export interface EncryptOptions {
  /** Fixed salt and application-server key pair, for the RFC 8291 Appendix A test vector only. */
  salt?: Uint8Array;
  serverKeys?: { publicKey: Uint8Array; privateKey: string };
}

/**
 * Encrypts one push message for a browser subscription: header (salt, record size, server public key) followed by a
 * single AES-128-GCM record of the payload and the 0x02 last-record delimiter, without padding.
 */
export async function encryptPayload(payload: Uint8Array, p256dh: string, auth: string, options: EncryptOptions = {}): Promise<Uint8Array> {
  if (payload.length > MAX_PAYLOAD_BYTES) throw new Error('push payload too large');
  const uaPublic = b64urlDecode(p256dh);
  const authSecret = b64urlDecode(auth);
  const salt = options.salt ?? crypto.getRandomValues(new Uint8Array(16));
  let asPublic: Uint8Array;
  let asPrivate: CryptoKey;
  if (options.serverKeys) {
    asPublic = options.serverKeys.publicKey;
    asPrivate = await crypto.subtle.importKey('jwk', p256Jwk(asPublic, options.serverKeys.privateKey), { name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
  } else {
    const pair = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']) as CryptoKeyPair;
    asPublic = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey) as ArrayBuffer);
    asPrivate = pair.privateKey;
  }
  const uaKey = await crypto.subtle.importKey('raw', buf(uaPublic), { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const ecdhSecret = new Uint8Array(await crypto.subtle.deriveBits(ecdh(uaKey), asPrivate, 256));
  const ikm = await hkdf(authSecret, ecdhSecret, concat(utf8('WebPush: info\0'), uaPublic, asPublic), 32);
  const cek = await hkdf(salt, ikm, utf8('Content-Encoding: aes128gcm\0'), 16);
  const nonce = await hkdf(salt, ikm, utf8('Content-Encoding: nonce\0'), 12);
  const aesKey = await crypto.subtle.importKey('raw', buf(cek), 'AES-GCM', false, ['encrypt']);
  const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: buf(nonce) }, aesKey, concat(payload, Uint8Array.of(2))));
  const header = new Uint8Array(16 + 4 + 1 + asPublic.length);
  header.set(salt, 0);
  new DataView(header.buffer).setUint32(16, RECORD_SIZE);
  header[20] = asPublic.length;
  header.set(asPublic, 21);
  return concat(header, sealed);
}

// ---------- RFC 8292 VAPID ----------
export interface VapidKeys { publicKey: string; privateKey: CryptoKey; subject: string }

export class VapidConfigError extends Error {}

/**
 * The VAPID keys from env, or null when Web Push is not configured. The private key (JWK or bare d, imported with x/y
 * of VAPID_PUBLIC_KEY) must sign something the public key verifies; otherwise a VapidConfigError says which part is
 * wrong without carrying any key material.
 */
export async function vapidKeys(env: Env): Promise<VapidKeys | null> {
  const pub = env.VAPID_PUBLIC_KEY?.trim();
  const priv = env.VAPID_PRIVATE_KEY?.trim();
  const subject = env.VAPID_SUBJECT?.trim();
  if (!pub || !priv || !subject) return null;
  let point: Uint8Array;
  let publicKey: CryptoKey;
  try {
    point = b64urlDecode(pub);
    publicKey = await crypto.subtle.importKey('jwk', p256Jwk(point), { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
  } catch {
    throw new VapidConfigError('VAPID_PUBLIC_KEY is not a base64url uncompressed P-256 point');
  }
  let privateKey: CryptoKey;
  try {
    const jwk: JsonWebKey = priv.startsWith('{') ? { ...(JSON.parse(priv) as JsonWebKey), key_ops: undefined, alg: undefined } : p256Jwk(point, priv);
    privateKey = await crypto.subtle.importKey('jwk', jwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  } catch {
    throw new VapidConfigError('VAPID_PRIVATE_KEY is not a P-256 JWK or base64url scalar matching VAPID_PUBLIC_KEY');
  }
  const probe = buf(utf8('rt-vapid-check'));
  const signature = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, privateKey, probe);
  if (!(await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, publicKey, signature, probe))) {
    throw new VapidConfigError('VAPID_PRIVATE_KEY does not belong to VAPID_PUBLIC_KEY');
  }
  return { publicKey: b64urlEncode(point), privateKey, subject };
}

/** vapidKeys for the routes: a broken configuration is logged as push_config_invalid and reads as "push off" (503). */
export async function configuredVapidKeys(env: Env): Promise<VapidKeys | null> {
  try {
    return await vapidKeys(env);
  } catch (error) {
    if (!(error instanceof VapidConfigError)) throw error;
    console.error(JSON.stringify({ event: 'push_config_invalid', reason: error.message }));
    throw new AppError(503, 'PUSH_CONFIG', 'Cấu hình thông báo đẩy của máy chủ không hợp lệ. Hãy báo chủ hệ thống.');
  }
}

/** ES256 JWT for one push service origin, valid 12 hours (RFC 8292 caps it at 24). */
export async function vapidJwt(audience: string, subject: string, privateKey: CryptoKey, now = Date.now()): Promise<string> {
  const header = b64urlEncode(utf8(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const claims = b64urlEncode(utf8(JSON.stringify({ aud: audience, exp: Math.floor(now / 1000) + 12 * 3600, sub: subject })));
  const input = `${header}.${claims}`;
  const signature = new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, privateKey, buf(utf8(input))));
  return `${input}.${b64urlEncode(signature)}`;
}

// ---------- subscriptions ----------
export interface PushSubscriptionRow { id: number; user_email: string; endpoint: string; p256dh: string; auth: string; created_at: string; last_ok_at: string }

const ENDPOINT_MAX = 1024;
const PER_USER_MAX = 20;
/**
 * The Worker posts to whatever endpoint a browser hands over, so only the known browser push services are accepted:
 * Chrome/Edge/Opera/Samsung (FCM), Firefox (Mozilla autopush), Safari (Apple) and legacy Edge (WNS).
 */
const PUSH_HOSTS = [/^fcm\.googleapis\.com$/, /^android\.googleapis\.com$/, /^updates\.push\.services\.mozilla\.com$/,
  /^([a-z0-9-]+\.)*push\.apple\.com$/, /^([a-z0-9-]+\.)*notify\.windows\.com$/];

function self(ctx: Ctx): string {
  // Device notifications belong to a signed-in person; the coding agent and Discord stand-ins have no browser.
  if (ctx.actor.kind === 'agent' || ctx.actor.id.includes(':')) throw forbidden();
  return ctx.actor.id;
}

function keyOf(value: unknown, bytes: number, name: string): string {
  const text = typeof value === 'string' ? value.trim() : '';
  let decoded: Uint8Array;
  try { decoded = b64urlDecode(text); } catch (error) {
    throw invalid(`Khoá ${name} của thiết bị không hợp lệ.`, { [name]: String(error instanceof Error ? error.message : error) });
  }
  if (decoded.length !== bytes || (name === 'p256dh' && decoded[0] !== 4)) throw invalid(`Khoá ${name} của thiết bị không hợp lệ.`);
  return text;
}

export function parseSubscription(body: Record<string, unknown>): { endpoint: string; p256dh: string; auth: string } {
  const endpoint = typeof body.endpoint === 'string' ? body.endpoint.trim() : '';
  if (!endpoint || endpoint.length > ENDPOINT_MAX) throw invalid('Địa chỉ nhận thông báo của thiết bị không hợp lệ.');
  let url: URL;
  try { url = new URL(endpoint); } catch { throw invalid('Địa chỉ nhận thông báo của thiết bị không hợp lệ.'); }
  if (url.protocol !== 'https:' || url.username || url.password || url.port) throw invalid('Địa chỉ nhận thông báo phải là https.');
  if (!PUSH_HOSTS.some((re) => re.test(url.hostname))) throw invalid('Dịch vụ thông báo của trình duyệt này chưa được hỗ trợ.');
  const keys = (body.keys ?? {}) as Record<string, unknown>;
  return { endpoint, p256dh: keyOf(keys.p256dh, 65, 'p256dh'), auth: keyOf(keys.auth, 16, 'auth') };
}

/** Saves this browser's subscription for the caller; a browser handed to another person moves to that person. */
export async function subscribe(ctx: Ctx, body: Record<string, unknown>): Promise<{ subscribed: true }> {
  const email = self(ctx);
  const sub = parseSubscription(body);
  await ctx.env.DB.batch([
    ctx.env.DB.prepare(
      `INSERT INTO push_subscriptions (user_email, endpoint, p256dh, auth, created_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (endpoint) DO UPDATE SET user_email = excluded.user_email, p256dh = excluded.p256dh, auth = excluded.auth`,
    ).bind(email, sub.endpoint, sub.p256dh, sub.auth, nowIso()),
    // Bounded per person: the oldest browsers beyond the cap are forgotten.
    ctx.env.DB.prepare(
      `DELETE FROM push_subscriptions WHERE user_email = ? AND id NOT IN
       (SELECT id FROM push_subscriptions WHERE user_email = ? ORDER BY id DESC LIMIT ?)`,
    ).bind(email, email, PER_USER_MAX),
  ]);
  return { subscribed: true };
}

/** Forgets one of the caller's own browsers; someone else's endpoint is left alone. */
export async function unsubscribe(ctx: Ctx, body: Record<string, unknown>): Promise<{ removed: number }> {
  const email = self(ctx);
  const endpoint = typeof body.endpoint === 'string' ? body.endpoint.trim() : '';
  if (!endpoint || endpoint.length > ENDPOINT_MAX) throw invalid('Thiếu địa chỉ nhận thông báo.');
  const result = await ctx.env.DB.prepare('DELETE FROM push_subscriptions WHERE user_email = ? AND endpoint = ?').bind(email, endpoint).run();
  return { removed: result.meta.changes ?? 0 };
}

// ---------- sending ----------
/** `high` (RT-0866): a high-risk alert; the service worker keeps it on screen, vibrates and does not stay silent. */
export interface PushMessage { title: string; body: string; url: string; tag?: string; high?: boolean }
export type FetchLike = (input: string, init: RequestInit) => Promise<Response>;
// Called unbound: a detached method reference to fetch can throw "Illegal invocation" on Workers.
const globalFetch: FetchLike = (input, init) => fetch(input, init);
type Outcome = 'sent' | 'gone' | 'failed';

/** Sends one message to one subscription. 404/410 mean the browser dropped it: the row is deleted. */
export async function sendPush(
  env: Env, keys: VapidKeys, sub: PushSubscriptionRow, message: PushMessage, fetcher: FetchLike = globalFetch, urgency: 'normal' | 'high' = 'normal',
): Promise<Outcome> {
  const body = await encryptPayload(utf8(JSON.stringify(message)), sub.p256dh, sub.auth);
  const jwt = await vapidJwt(new URL(sub.endpoint).origin, keys.subject, keys.privateKey);
  let response: Response;
  try {
    response = await fetcher(sub.endpoint, {
      method: 'POST',
      headers: {
        'Content-Encoding': 'aes128gcm', 'Content-Type': 'application/octet-stream', TTL: '86400', Urgency: urgency,
        Authorization: `vapid t=${jwt}, k=${keys.publicKey}`,
      },
      body,
    });
  } catch (error) {
    console.error(JSON.stringify({ event: 'push_failed', id: sub.id, error: String(error) }));
    return 'failed';
  }
  if (response.status === 404 || response.status === 410) {
    await env.DB.prepare('DELETE FROM push_subscriptions WHERE id = ?').bind(sub.id).run();
    return 'gone';
  }
  if (!response.ok) {
    console.error(JSON.stringify({ event: 'push_failed', id: sub.id, status: response.status }));
    return 'failed';
  }
  await env.DB.prepare('UPDATE push_subscriptions SET last_ok_at = ? WHERE id = ?').bind(nowIso(), sub.id).run();
  return 'sent';
}

export const TEST_MESSAGE: PushMessage = {
  title: 'Thông báo thử từ Request Tracking',
  body: 'Thông báo đẩy đã hoạt động trên thiết bị này.',
  url: '/privacy',
  tag: 'rt-test',
};

/** The test push: only to the caller's own browsers. */
export async function sendTestPush(ctx: Ctx, fetcher: FetchLike = globalFetch): Promise<{ sent: number; removed: number; failed: number }> {
  const email = self(ctx);
  const keys = await configuredVapidKeys(ctx.env);
  if (!keys) throw new AppError(503, 'PUSH_OFF', 'Máy chủ chưa bật thông báo đẩy.');
  const subs = await ctx.env.DB.prepare('SELECT * FROM push_subscriptions WHERE user_email = ? ORDER BY id').bind(email).all<PushSubscriptionRow>();
  if (subs.results.length === 0) throw invalid('Chưa có thiết bị nào bật thông báo. Hãy bật trước rồi gửi thử.');
  const outcomes = await Promise.all(subs.results.map((sub) => sendPush(ctx.env, keys, sub, TEST_MESSAGE, fetcher)));
  return {
    sent: outcomes.filter((o) => o === 'sent').length,
    removed: outcomes.filter((o) => o === 'gone').length,
    failed: outcomes.filter((o) => o === 'failed').length,
  };
}

/**
 * Calls the owner on their phone when a request waits for their decision: one push per browser of every active owner,
 * high urgency so it wakes the phone, one tag per request so a repeat replaces the earlier notice. Push off, no owner
 * browser or a failing push service only log: this runs after the response and must never fail the action behind it.
 */
export async function pushOwners(env: Env, requestId: number, headline: string, fetcher: FetchLike = globalFetch): Promise<void> {
  try {
    const row = await env.DB.prepare('SELECT title FROM requests WHERE id = ?').bind(requestId).first<{ title: string }>();
    if (!row) return;
    await pushOwnersMessage(env, {
      title: `${requestCode(requestId)} cần chủ dự án quyết định`,
      body: `${headline.slice(0, 120)}\n${row.title.slice(0, 120)}`,
      url: `/r/${requestId}`,
      tag: `rt-decision-${requestId}`,
    }, fetcher);
  } catch (error) {
    console.error(JSON.stringify({ event: 'owner_push_failed', requestId, error: String(error) }));
  }
}

/** One message to every browser of every active owner, high urgency. Logs failures, never throws. */
export async function pushOwnersMessage(env: Env, message: PushMessage, fetcher: FetchLike = globalFetch): Promise<void> {
  try {
    const keys = await configuredVapidKeys(env);
    if (!keys) return;
    const subs = await env.DB.prepare(
      `SELECT s.* FROM push_subscriptions s JOIN users u ON u.email = s.user_email
       WHERE u.role = 'owner' AND u.active = 1 ORDER BY s.id`,
    ).all<PushSubscriptionRow>();
    const outcomes = await Promise.all(subs.results.map((sub) => sendPush(env, keys, sub, message, fetcher, 'high')));
    console.info(JSON.stringify({ event: 'owner_push', tag: message.tag ?? '', sent: outcomes.filter((o) => o === 'sent').length, devices: outcomes.length }));
  } catch (error) {
    console.error(JSON.stringify({ event: 'owner_push_failed', tag: message.tag ?? '', error: String(error) }));
  }
}
