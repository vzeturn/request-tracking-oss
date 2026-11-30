import { AppError, csv, nowIso, type Actor, type Env } from './env';
import type { Role } from './shared';
import { sessionRef } from './sessions';

interface Jwk { kid: string; kty: string; n: string; e: string; alg?: string }

let cachedKeys: { at: number; keys: Map<string, CryptoKey> } | null = null;
const KEYS_TTL_MS = 60 * 60 * 1000;

export function b64url(text: string): Uint8Array {
  const base64 = text.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(text.length / 4) * 4, '=');
  return Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));
}

export async function accessKeys(env: Env, forceRefresh: boolean): Promise<Map<string, CryptoKey>> {
  if (!forceRefresh && cachedKeys && Date.now() - cachedKeys.at < KEYS_TTL_MS) return cachedKeys.keys;
  const response = await fetch(`https://${env.ACCESS_TEAM_DOMAIN}/cdn-cgi/access/certs`, { signal: AbortSignal.timeout(5000) });
  if (!response.ok) throw new AppError(503, 'AUTH_UNAVAILABLE', 'Không tải được khóa xác thực của Cloudflare Access.');
  const { keys } = (await response.json()) as { keys: Jwk[] };
  const map = new Map<string, CryptoKey>();
  for (const jwk of keys) {
    map.set(jwk.kid, await crypto.subtle.importKey(
      'jwk', jwk as unknown as JsonWebKey, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify'],
    ));
  }
  cachedKeys = { at: Date.now(), keys: map };
  return map;
}

/**
 * Verifies the Cloudflare Access token and returns the signed-in e-mail. Access proves who the person is;
 * whether they may use the app is decided by the `users` table, not by the Access policy.
 */
export async function verifyAccessJwt(env: Env, token: string): Promise<string> {
  const unauthenticated = new AppError(401, 'UNAUTHENTICATED', 'Phiên đăng nhập không hợp lệ. Hãy tải lại trang để đăng nhập.');
  const parts = token.split('.');
  if (parts.length !== 3) throw unauthenticated;
  let header: { kid?: string; alg?: string };
  let payload: { aud?: string[] | string; exp?: number; iss?: string; email?: string };
  try {
    header = JSON.parse(new TextDecoder().decode(b64url(parts[0]!)));
    payload = JSON.parse(new TextDecoder().decode(b64url(parts[1]!)));
  } catch {
    throw unauthenticated;
  }
  if (header.alg !== 'RS256' || !header.kid) throw unauthenticated;
  let key = (await accessKeys(env, false)).get(header.kid);
  // Access rotates its keys; an unknown kid is worth exactly one refresh.
  if (!key) key = (await accessKeys(env, true)).get(header.kid);
  if (!key) throw unauthenticated;
  const valid = await crypto.subtle.verify(
    'RSASSA-PKCS1-v1_5', key, b64url(parts[2]!), new TextEncoder().encode(`${parts[0]}.${parts[1]}`),
  );
  const audiences = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
  if (
    !valid || !csv(env.ACCESS_AUD).some((aud) => audiences.includes(aud)) || payload.iss !== `https://${env.ACCESS_TEAM_DOMAIN}` ||
    typeof payload.exp !== 'number' || payload.exp * 1000 < Date.now() || !payload.email
  ) {
    throw unauthenticated;
  }
  return payload.email.toLowerCase();
}

/** The e-mail Cloudflare Access vouches for on this request (only the /login path sits behind Access). */
export async function accessEmail(env: Env, request: Request): Promise<string> {
  const token = request.headers.get('Cf-Access-Jwt-Assertion');
  if (!token) throw new AppError(401, 'UNAUTHENTICATED', 'Chưa đăng nhập.');
  return verifyAccessJwt(env, token);
}

/**
 * E-mail → row in `users`. Owners named in OWNER_EMAILS are created on first sign-in. Test accounts (RT-0193) are
 * refused unless `capture` says the session is a scoped capture session made by the hub itself.
 */
export async function userActor(env: Env, email: string, capture = false): Promise<Actor> {
  let user = await env.DB.prepare('SELECT * FROM users WHERE email = ?').bind(email).first<Record<string, unknown>>();
  if (!user && csv(env.OWNER_EMAILS).map((entry) => entry.toLowerCase()).includes(email)) {
    await env.DB.prepare(
      "INSERT INTO users (email, name, org, role, active, created_at) VALUES (?, ?, 'sr', 'owner', 1, ?) ON CONFLICT (email) DO NOTHING",
    ).bind(email, 'Chủ dự án', nowIso()).run();
    user = await env.DB.prepare('SELECT * FROM users WHERE email = ?').bind(email).first<Record<string, unknown>>();
  }
  if (!user || user.active !== 1 || (user.test_account === 1 && !capture)) {
    throw new AppError(403, 'NOT_INVITED', `Tài khoản ${email} chưa được cấp quyền. Liên hệ chủ dự án để được thêm vào hệ thống.`);
  }
  return { kind: user.role as Role, id: email, name: user.name as string, source: 'web', org: user.org as string };
}

/** Resolves the web user from the Worker's own session cookie (ADR 0003). */
export async function webActor(env: Env, request: Request): Promise<Actor> {
  if (env.ENVIRONMENT === 'dev' && env.DEV_USER_EMAIL) {
    return userActor(env, (request.headers.get('X-Dev-User') ?? env.DEV_USER_EMAIL).toLowerCase());
  }
  const session = await sessionRef(env, request);
  if (!session) throw new AppError(401, 'UNAUTHENTICATED', 'Chưa đăng nhập.');
  if (session.scopeRequestId === null) return userActor(env, session.email);
  // A capture session (RT-0193): only a test account, seen as a member of the scoped request's organisation.
  const actor = await userActor(env, session.email, true);
  const test = await env.DB.prepare('SELECT test_account FROM users WHERE email = ?').bind(session.email).first<{ test_account: number }>();
  if (test?.test_account !== 1) throw new AppError(401, 'UNAUTHENTICATED', 'Chưa đăng nhập.');
  return { ...actor, org: session.scopeOrg ?? '', scope: session.scopeRequestId, ...(session.scopePages ? { scopePages: true } : {}), ...(session.scopeLibrary ? { scopeLibrary: true } : {}), ...(session.scopeViews ? { scopeViews: true } : {}) };
}
