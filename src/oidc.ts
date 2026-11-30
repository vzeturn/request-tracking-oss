import { partnerName } from './deployment';
import { nowIso, safeEqual, type Env } from './env';
import { sessionRef } from './sessions';

/**
 * The hub as an OpenID Connect provider for Cloudflare Access (RT-0255, ADR 0047). The platform consoles' Access apps
 * use this one identity provider ("Generic OIDC"), so whoever already has a hub session — from /login (e-mail code) or
 * from a trust link (/device/<code>, one year) — walks into any console without a new e-mail code. Without a hub session
 * the authorize step sends the browser to /login, which asks for the e-mail code as before.
 *
 * One client (Cloudflare Access of the team domain), authorization code flow only, optional PKCE S256, RS256 tokens
 * signed with the private JWK in OIDC_SIGNING_KEY. Codes live 60 seconds and are spent by a single UPDATE.
 */

const CODE_SECONDS = 60;
const TOKEN_SECONDS = 300;
const enc = new TextEncoder();

const hex = (bytes: ArrayBuffer | Uint8Array): string =>
  [...(bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes))].map((b) => b.toString(16).padStart(2, '0')).join('');
const sha256Hex = async (text: string): Promise<string> => hex(await crypto.subtle.digest('SHA-256', enc.encode(text)));
const b64urlBytes = (bytes: Uint8Array): string => {
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};
const b64urlJson = (value: unknown): string => b64urlBytes(enc.encode(JSON.stringify(value)));
const fromB64url = (text: string): Uint8Array => {
  const base64 = text.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(text.length / 4) * 4, '=');
  return Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));
};

export const oidcConfigured = (env: Env): boolean => Boolean(env.OIDC_CLIENT_ID && env.OIDC_CLIENT_SECRET && env.OIDC_SIGNING_KEY);
/** The only place a code may be sent: the Access callback of the hub's own team domain. */
export const accessCallback = (env: Env): string => `https://${env.ACCESS_TEAM_DOMAIN}/cdn-cgi/access/callback`;

type PrivateJwk = JsonWebKey & { kid?: string };
let cachedKey: { source: string; sign: CryptoKey; verify: CryptoKey; publicJwk: Record<string, string> } | null = null;

async function keys(env: Env): Promise<NonNullable<typeof cachedKey>> {
  const source = env.OIDC_SIGNING_KEY ?? '';
  if (cachedKey && cachedKey.source === source) return cachedKey;
  const jwk = JSON.parse(source) as PrivateJwk;
  const algorithm = { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' };
  const kid = jwk.kid || (await sha256Hex(`${jwk.n}.${jwk.e}`)).slice(0, 16);
  const publicJwk = { kty: 'RSA', n: jwk.n ?? '', e: jwk.e ?? '', alg: 'RS256', use: 'sig', kid };
  const sign = await crypto.subtle.importKey('jwk', { ...jwk, alg: 'RS256', key_ops: ['sign'] }, algorithm, false, ['sign']);
  const verify = await crypto.subtle.importKey('jwk', { kty: 'RSA', n: publicJwk.n, e: publicJwk.e, alg: 'RS256', ext: true }, algorithm, false, ['verify']);
  cachedKey = { source, sign, verify, publicJwk };
  return cachedKey;
}

async function signJwt(env: Env, payload: Record<string, unknown>): Promise<string> {
  const key = await keys(env);
  const body = `${b64urlJson({ alg: 'RS256', typ: 'JWT', kid: key.publicJwk.kid })}.${b64urlJson(payload)}`;
  const signature = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key.sign, enc.encode(body));
  return `${body}.${b64urlBytes(new Uint8Array(signature))}`;
}

/** Payload of a token this hub signed, when the signature, audience and expiry hold; else null. */
export async function verifyHubJwt(env: Env, token: string, audience: string): Promise<Record<string, unknown> | null> {
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  try {
    const key = await keys(env);
    const ok = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key.verify, fromB64url(parts[2]!), enc.encode(`${parts[0]}.${parts[1]}`));
    if (!ok) return null;
    const payload = JSON.parse(new TextDecoder().decode(fromB64url(parts[1]!))) as Record<string, unknown>;
    if (payload.iss !== env.PUBLIC_URL || payload.aud !== audience) return null;
    if (typeof payload.exp !== 'number' || payload.exp * 1000 < Date.now()) return null;
    return payload;
  } catch {
    // A malformed token is just an invalid one.
    return null;
  }
}

const json = (body: unknown, status = 200, extra: Record<string, string> = {}): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store', ...extra } });
const tokenError = (error: string, description: string, status = 400): Response => json({ error, error_description: description }, status);
const notConfigured = (): Response => json({ error: 'temporarily_unavailable', error_description: 'OIDC is not configured on this hub.' }, 503);

export function discovery(env: Env): Response {
  const base = env.PUBLIC_URL;
  return json({
    issuer: base,
    authorization_endpoint: `${base}/oidc/authorize`,
    token_endpoint: `${base}/oidc/token`,
    userinfo_endpoint: `${base}/oidc/userinfo`,
    jwks_uri: `${base}/oidc/jwks`,
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code'],
    subject_types_supported: ['public'],
    id_token_signing_alg_values_supported: ['RS256'],
    scopes_supported: ['openid', 'email', 'profile'],
    token_endpoint_auth_methods_supported: ['client_secret_basic', 'client_secret_post'],
    code_challenge_methods_supported: ['S256'],
    claims_supported: ['iss', 'sub', 'aud', 'exp', 'iat', 'nonce', 'email', 'email_verified', 'name'],
  }, 200, { 'cache-control': 'public, max-age=300' });
}

export async function jwks(env: Env): Promise<Response> {
  if (!oidcConfigured(env)) return notConfigured();
  return json({ keys: [(await keys(env)).publicJwk] }, 200, { 'cache-control': 'public, max-age=300' });
}

/** Result of the authorize step: where the browser goes next, or a page to show when the request itself is bad. */
export type AuthorizeOutcome = { redirect: string } | { error: string };

/**
 * Checks the request; a person with a live hub session gets a code at once, everyone else goes through /login first
 * and comes back here. Errors before redirect_uri is trusted are shown, never redirected (RFC 6749 §4.1.2.1).
 */
export async function authorize(env: Env, request: Request): Promise<AuthorizeOutcome> {
  if (!oidcConfigured(env)) return { error: 'Hub chưa bật đăng nhập một lần cho bảng quản trị.' };
  const url = new URL(request.url);
  const q = url.searchParams;
  const clientId = q.get('client_id') ?? '';
  const redirectUri = q.get('redirect_uri') ?? '';
  if (!safeEqual(clientId, env.OIDC_CLIENT_ID!) || redirectUri !== accessCallback(env)) {
    return { error: `Yêu cầu đăng nhập không đến từ Cloudflare Access của ${partnerName(env)}.` };
  }
  const state = q.get('state') ?? '';
  const back = (params: Record<string, string>): AuthorizeOutcome => {
    const target = new URL(redirectUri);
    for (const [k, v] of Object.entries(params)) target.searchParams.set(k, v);
    if (state) target.searchParams.set('state', state);
    return { redirect: target.toString() };
  };
  const nonce = q.get('nonce') ?? '';
  const challenge = q.get('code_challenge') ?? '';
  const method = q.get('code_challenge_method') ?? '';
  if (q.get('response_type') !== 'code') return back({ error: 'unsupported_response_type' });
  if (!(q.get('scope') ?? '').split(' ').includes('openid')) return back({ error: 'invalid_scope' });
  if (state.length > 4096 || nonce.length > 512) return back({ error: 'invalid_request' });
  if (challenge && (method !== 'S256' || !/^[A-Za-z0-9_-]{43,128}$/.test(challenge))) return back({ error: 'invalid_request' });

  const session = await sessionRef(env, request);
  // A capture session (test account, one request) never signs anyone into a console.
  if (!session || session.scopeRequestId !== null) {
    return { redirect: `/login?next=${encodeURIComponent(`${url.pathname}${url.search}`)}` };
  }
  const user = await env.DB.prepare('SELECT active FROM users WHERE email = ?').bind(session.email).first<{ active: number }>();
  if (!user || user.active !== 1) return back({ error: 'access_denied' });

  const code = hex(crypto.getRandomValues(new Uint8Array(32)));
  const now = Date.now();
  await env.DB.prepare('DELETE FROM oidc_codes WHERE expires_at < ?').bind(new Date(now - 86400_000).toISOString()).run();
  await env.DB.prepare(
    `INSERT INTO oidc_codes (code_hash, email, client_id, redirect_uri, nonce, code_challenge, created_at, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).bind(await sha256Hex(code), session.email, clientId, redirectUri, nonce, challenge,
    new Date(now).toISOString(), new Date(now + CODE_SECONDS * 1000).toISOString()).run();
  console.info(JSON.stringify({ event: 'oidc_code_issued', email: session.email }));
  return back({ code });
}

/** The client's credentials, from HTTP Basic or the form body. */
function clientOf(request: Request, form: URLSearchParams): { id: string; secret: string } {
  const header = request.headers.get('Authorization') ?? '';
  if (header.startsWith('Basic ')) {
    try {
      const [id, ...rest] = atob(header.slice(6)).split(':');
      return { id: decodeURIComponent(id ?? ''), secret: decodeURIComponent(rest.join(':')) };
    } catch {
      // Falls through to the form credentials.
    }
  }
  return { id: form.get('client_id') ?? '', secret: form.get('client_secret') ?? '' };
}

export async function token(env: Env, request: Request): Promise<Response> {
  if (!oidcConfigured(env)) return notConfigured();
  const form = new URLSearchParams(await request.text());
  const client = clientOf(request, form);
  if (!safeEqual(client.id, env.OIDC_CLIENT_ID!) || !safeEqual(client.secret, env.OIDC_CLIENT_SECRET!)) {
    console.warn(JSON.stringify({ event: 'oidc_client_refused' }));
    return tokenError('invalid_client', 'Client authentication failed.', 401);
  }
  if (form.get('grant_type') !== 'authorization_code') return tokenError('unsupported_grant_type', 'Only authorization_code.');
  const code = form.get('code') ?? '';
  if (!/^[0-9a-f]{64}$/.test(code)) return tokenError('invalid_grant', 'Unknown code.');
  const now = nowIso();
  const row = await env.DB.prepare(
    `UPDATE oidc_codes SET used_at = ? WHERE code_hash = ? AND used_at IS NULL AND expires_at > ?
     RETURNING email, client_id, redirect_uri, nonce, code_challenge`,
  ).bind(now, await sha256Hex(code), now).first<{ email: string; client_id: string; redirect_uri: string; nonce: string; code_challenge: string }>();
  if (!row || row.client_id !== client.id || row.redirect_uri !== (form.get('redirect_uri') ?? '')) {
    return tokenError('invalid_grant', 'Code is unknown, used, expired or bound to another redirect.');
  }
  if (row.code_challenge) {
    const verifier = form.get('code_verifier') ?? '';
    const digest = b64urlBytes(new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(verifier))));
    if (!verifier || !safeEqual(digest, row.code_challenge)) return tokenError('invalid_grant', 'PKCE verification failed.');
  }
  const user = await env.DB.prepare('SELECT name, active FROM users WHERE email = ?').bind(row.email).first<{ name: string; active: number }>();
  if (!user || user.active !== 1) return tokenError('invalid_grant', 'The account is no longer active.');

  const iat = Math.floor(Date.now() / 1000);
  const claims = { sub: row.email, email: row.email, email_verified: true, name: user.name || row.email };
  const idToken = await signJwt(env, { iss: env.PUBLIC_URL, aud: client.id, iat, exp: iat + TOKEN_SECONDS, ...(row.nonce ? { nonce: row.nonce } : {}), ...claims });
  const accessToken = await signJwt(env, { iss: env.PUBLIC_URL, aud: `${env.PUBLIC_URL}/oidc/userinfo`, iat, exp: iat + TOKEN_SECONDS, ...claims });
  console.info(JSON.stringify({ event: 'oidc_token_issued', email: row.email }));
  return json({ access_token: accessToken, token_type: 'Bearer', expires_in: TOKEN_SECONDS, id_token: idToken, scope: 'openid email profile' });
}

export async function userinfo(env: Env, request: Request): Promise<Response> {
  if (!oidcConfigured(env)) return notConfigured();
  const header = request.headers.get('Authorization') ?? '';
  const payload = header.startsWith('Bearer ') ? await verifyHubJwt(env, header.slice(7), `${env.PUBLIC_URL}/oidc/userinfo`) : null;
  if (!payload) return json({ error: 'invalid_token' }, 401, { 'WWW-Authenticate': 'Bearer error="invalid_token"' });
  const { sub, email, email_verified, name } = payload;
  return json({ sub, email, email_verified, name });
}
