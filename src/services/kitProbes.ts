import { decodeHeader, skip, type Fetcher } from './flyMint';
import type { ProbeResult } from './kitExpiry';

/**
 * Probes of one kit key (RT-1083, ADR 0134): what the provider says about the key right now, with the key itself and
 * nothing else. Fetchers are injected so tests use hand-written fakes. A probe never throws: a network error or an
 * answer it does not understand is `unknown`, never `revoked`, so a flaky provider does not trigger a renewal.
 */

const FETCH_MS = 15_000;
const MACHINES = 'https://api.machines.dev/v1';
const FLY_GRAPHQL = 'https://api.fly.io/graphql';
const GITHUB_API = 'https://api.github.com';
const SENTRY_API = 'https://de.sentry.io/api/0';
const CF_API = 'https://api.cloudflare.com/client/v4';
/** superfly/macaroon CavValidityWindow: [notBefore, notAfter] in Unix seconds. */
const CAV_VALIDITY_WINDOW = 0;
const MIN_PLAUSIBLE_S = Date.parse('2015-01-01T00:00:00Z') / 1000;
const MAX_PLAUSIBLE_S = Date.parse('2100-01-01T00:00:00Z') / 1000;

const unknown: ProbeResult = { status: 'unknown', expiresMs: null };

const authHeader = (token: string): string => {
  const t = token.trim();
  if (t.startsWith('FlyV1 ')) return t;
  return t.startsWith('fm2_') ? `FlyV1 ${t}` : `Bearer ${t}`;
};

function u(buf: Uint8Array, pos: number, n: number): number {
  if (pos + n > buf.length) throw new Error('truncated msgpack');
  let v = 0;
  for (let i = 0; i < n; i += 1) v = v * 256 + buf[pos + i]!;
  return v;
}

/** Array header at `pos`: [length, position of the first element]. */
function arrayHeader(buf: Uint8Array, pos: number): [number, number] {
  const b = buf[pos]!;
  if ((b & 0xf0) === 0x90) return [b & 0x0f, pos + 1];
  if (b === 0xdc) return [u(buf, pos + 1, 2), pos + 3];
  if (b === 0xdd) return [u(buf, pos + 1, 4), pos + 5];
  throw new Error(`msgpack array expected at ${pos}`);
}

/** A msgpack integer at `pos` as a number (unsigned or signed, up to 2^53), or null when it is not one. */
function intAt(buf: Uint8Array, pos: number): number | null {
  const b = buf[pos];
  if (b === undefined) return null;
  if (b <= 0x7f) return b;
  switch (b) {
    case 0xcc: return u(buf, pos + 1, 1);
    case 0xcd: return u(buf, pos + 1, 2);
    case 0xce: return u(buf, pos + 1, 4);
    case 0xcf: return u(buf, pos + 1, 8);
    case 0xd2: return u(buf, pos + 1, 4) | 0;
    default: return null;
  }
}

/**
 * The earliest notAfter (ms) of the ValidityWindow caveats on a Fly token's permission macaroons, or null when none
 * carries one. The caveat type number and body shape come from superfly/macaroon; a body that is not two plausible Unix
 * times (2015-2100, notAfter after notBefore) is ignored, so a wrong guess reads as "no expiry known", never as expired.
 */
export function flyExpiryMs(token: string): number | null {
  let earliest: number | null = null;
  try {
    for (const mac of decodeHeader(token.trim().startsWith('FlyV1') ? token : `FlyV1 ${token}`)) {
      const [, first] = arrayHeader(mac, 0);
      const caveatsAt = skip(mac, skip(mac, first));
      const [count, start] = arrayHeader(mac, caveatsAt);
      let pos = start;
      for (let i = 0; i + 1 < count; i += 2) {
        const type = intAt(mac, pos);
        const body = skip(mac, pos);
        pos = skip(mac, body);
        if (type !== CAV_VALIDITY_WINDOW || (mac[body]! & 0xf0) !== 0x90) continue;
        const [fields, at] = arrayHeader(mac, body);
        const notBefore = intAt(mac, at);
        const notAfter = fields === 2 && notBefore !== null ? intAt(mac, skip(mac, at)) : null;
        if (notBefore === null || notAfter === null || notAfter <= notBefore) continue;
        if (notAfter < MIN_PLAUSIBLE_S || notAfter > MAX_PLAUSIBLE_S) continue;
        earliest = earliest === null ? notAfter * 1000 : Math.min(earliest, notAfter * 1000);
      }
    }
  } catch (error) {
    console.warn(JSON.stringify({ event: 'kit_probe_fly_expiry_unreadable', error: error instanceof Error ? error.message : 'unknown' }));
    return null;
  }
  return earliest;
}

async function call(fetcher: Fetcher, url: string, init: RequestInit): Promise<Response | null> {
  try {
    return await fetcher(url, { ...init, signal: AbortSignal.timeout(FETCH_MS) });
  } catch (error) {
    console.warn(JSON.stringify({ event: 'kit_probe_network_failed', host: new URL(url).host, error: error instanceof Error ? error.name : 'Error' }));
    return null;
  }
}

/** A Fly app token: Machines API on the app. 200 ok, 404 the app is gone, 401 the token is revoked. */
export async function probeFlyApp(token: string, app: string, fetcher: Fetcher = fetch): Promise<ProbeResult> {
  const response = await call(fetcher, `${MACHINES}/apps/${encodeURIComponent(app)}`, { headers: { Authorization: authHeader(token), Accept: 'application/json' } });
  if (!response) return unknown;
  const expiresMs = flyExpiryMs(token);
  if (response.status === 404) return { status: 'app_gone', expiresMs };
  if (response.status === 401) return { status: 'revoked', expiresMs };
  return response.ok ? { status: 'ok', expiresMs } : unknown;
}

/** A Fly org token: GraphQL viewer. 401 revoked; a clean answer ok. */
export async function probeFlyOrg(token: string, fetcher: Fetcher = fetch): Promise<ProbeResult> {
  const response = await call(fetcher, FLY_GRAPHQL, {
    method: 'POST', headers: { Authorization: authHeader(token), 'content-type': 'application/json' },
    body: JSON.stringify({ query: '{ viewer { id } }' }),
  });
  if (!response) return unknown;
  const expiresMs = flyExpiryMs(token);
  if (response.status === 401) return { status: 'revoked', expiresMs };
  if (!response.ok) return unknown;
  const body = await response.json().catch(() => null) as { data?: { viewer?: unknown } } | null;
  return body?.data?.viewer ? { status: 'ok', expiresMs } : unknown;
}

interface CfEnvelope<T> { success?: boolean; result?: T }
interface CfVerify { id?: string; status?: string; expires_on?: string }

/** A Cloudflare user API token: /user/tokens/verify. Not active or 401 = revoked; expires_on is its expiry. */
export async function probeCloudflare(token: string, fetcher: Fetcher = fetch): Promise<ProbeResult & { id: string }> {
  const response = await call(fetcher, `${CF_API}/user/tokens/verify`, { headers: { Authorization: `Bearer ${token.trim()}` } });
  if (!response) return { ...unknown, id: '' };
  if (response.status === 401) return { status: 'revoked', expiresMs: null, id: '' };
  if (!response.ok) return { ...unknown, id: '' };
  const body = await response.json().catch(() => null) as CfEnvelope<CfVerify> | null;
  const result = body?.result;
  if (!body?.success || !result) return { ...unknown, id: '' };
  const expires = result.expires_on ? Date.parse(result.expires_on) : NaN;
  return { status: result.status === 'active' ? 'ok' : 'revoked', expiresMs: Number.isFinite(expires) ? expires : null, id: result.id ?? '' };
}

export interface RenewedCloudflare { token: string; expiresMs: number; oldId: string }

/**
 * Cuts a replacement for a Cloudflare user token: same policies and conditions, expiring `validDays` from `now`, then
 * proves it with verify. The old token is NOT touched here (the caller stores the new one first, then calls
 * deleteCloudflareToken). Null when the token may not manage tokens (403) or any step fails.
 */
export async function createCloudflareReplacement(token: string, now: number, validDays: number, fetcher: Fetcher = fetch): Promise<RenewedCloudflare | null> {
  const auth = { Authorization: `Bearer ${token.trim()}` };
  const old = await probeCloudflare(token, fetcher);
  if (old.status !== 'ok' || !old.id) return null;
  const detail = await call(fetcher, `${CF_API}/user/tokens/${encodeURIComponent(old.id)}`, { headers: auth });
  if (!detail?.ok) return null;
  const spec = (await detail.json().catch(() => null) as CfEnvelope<{ name?: string; policies?: unknown; condition?: unknown }> | null)?.result;
  if (!spec?.policies) return null;
  const expiresMs = now + validDays * 86_400_000;
  const stamp = new Date(now).toISOString().slice(0, 10);
  const created = await call(fetcher, `${CF_API}/user/tokens`, {
    method: 'POST', headers: { ...auth, 'content-type': 'application/json' },
    body: JSON.stringify({ name: `${String(spec.name ?? 'kit').replace(/ \d{4}-\d{2}-\d{2}$/, '')} ${stamp}`.slice(0, 120), policies: spec.policies, condition: spec.condition, expires_on: new Date(expiresMs).toISOString() }),
  });
  if (!created?.ok) return null;
  const value = (await created.json().catch(() => null) as CfEnvelope<{ value?: string }> | null)?.result?.value;
  if (!value) return null;
  const proof = await probeCloudflare(value, fetcher);
  return proof.status === 'ok' ? { token: value, expiresMs: proof.expiresMs ?? expiresMs, oldId: old.id } : null;
}

/** Revokes the old Cloudflare token by id (called with the old token itself, after the new one is stored). */
export async function deleteCloudflareToken(token: string, id: string, fetcher: Fetcher = fetch): Promise<boolean> {
  const response = await call(fetcher, `${CF_API}/user/tokens/${encodeURIComponent(id)}`, { method: 'DELETE', headers: { Authorization: `Bearer ${token.trim()}` } });
  return response?.ok === true;
}

/**
 * A GitHub token: GET /user. 401 = revoked (bad or expired); a clean answer is ok, and the
 * `github-authentication-token-expiration` header (fine-grained and classic PATs) is its expiry. A 403 (rate limit,
 * SSO) or any other answer is unknown, never revoked.
 */
export async function probeGitHub(token: string, fetcher: Fetcher = fetch): Promise<ProbeResult> {
  const response = await call(fetcher, `${GITHUB_API}/user`, {
    headers: { Authorization: `Bearer ${token.trim()}`, Accept: 'application/vnd.github+json', 'User-Agent': 'rt-kit-probe' },
  });
  if (!response) return unknown;
  if (response.status === 401) return { status: 'revoked', expiresMs: null };
  if (!response.ok) return unknown;
  const raw = response.headers.get('github-authentication-token-expiration');
  const parsed = raw ? Date.parse(raw.replace(' UTC', 'Z').replace(' ', 'T')) : NaN;
  return { status: 'ok', expiresMs: Number.isFinite(parsed) ? parsed : null };
}

/** A Sentry auth token (the hub's org lives in the German region, like postReleaseSignals): GET /api/0/organizations/. 401 = revoked; a clean answer is ok (Sentry tokens carry no expiry). */
export async function probeSentry(token: string, fetcher: Fetcher = fetch): Promise<ProbeResult> {
  const response = await call(fetcher, `${SENTRY_API}/organizations/`, { headers: { Authorization: `Bearer ${token.trim()}` } });
  if (!response) return unknown;
  if (response.status === 401) return { status: 'revoked', expiresMs: null };
  return response.ok ? { status: 'ok', expiresMs: null } : unknown;
}

/** One read-only call per provider; only 401 = revoked, other errors = unknown (a flaky provider revokes nothing). */
export async function probeProviderKey(name: string, token: string, fetcher: Fetcher = fetch): Promise<ProbeResult> {
  const t = token.trim();
  let url: string;
  let headers: Record<string, string>;
  if (name.startsWith('DISCORD_BOT_TOKEN')) {
    url = 'https://discord.com/api/v10/users/@me'; headers = { Authorization: `Bot ${t}`, 'User-Agent': 'DiscordBot (rt-kit-probe, 1)' };
  } else if (name.startsWith('ANTHROPIC_API_KEY')) {
    url = 'https://api.anthropic.com/v1/models?limit=1'; headers = { 'x-api-key': t, 'anthropic-version': '2023-06-01' };
  } else if (name.startsWith('POSTHOG_PERSONAL_API_KEY')) {
    url = 'https://us.posthog.com/api/users/@me/'; headers = { Authorization: `Bearer ${t}` };
  } else if (name.startsWith('STRIPE_SECRET_KEY')) {
    url = 'https://api.stripe.com/v1/balance'; headers = { Authorization: `Bearer ${t}` };
  } else return unknown;
  const response = await call(fetcher, url, { headers });
  if (!response) return unknown;
  if (response.status === 401) return { status: 'revoked', expiresMs: null };
  return response.ok ? { status: 'ok', expiresMs: null } : unknown;
}

const AWS_STS_HOST = 'sts.amazonaws.com';
const AWS_REGION = 'us-east-1';
const enc = new TextEncoder();
const hex = (buf: ArrayBuffer): string => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');

async function sha256Hex(text: string): Promise<string> {
  return hex(await crypto.subtle.digest('SHA-256', enc.encode(text)));
}

async function hmac(key: ArrayBuffer | string, data: string): Promise<ArrayBuffer> {
  const raw = typeof key === 'string' ? enc.encode(key) : key;
  const k = await crypto.subtle.importKey('raw', raw, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return crypto.subtle.sign('HMAC', k, enc.encode(data));
}

/** AWS Signature V4 Authorization header for the STS GetCallerIdentity POST (global endpoint, us-east-1). */
export async function signStsRequest(accessKeyId: string, secret: string, body: string, now: Date): Promise<Record<string, string>> {
  const amzDate = now.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
  const day = amzDate.slice(0, 8);
  const type = 'application/x-www-form-urlencoded; charset=utf-8';
  const signedHeaders = 'content-type;host;x-amz-date';
  const canonical = ['POST', '/', '', `content-type:${type}`, `host:${AWS_STS_HOST}`, `x-amz-date:${amzDate}`, '', signedHeaders, await sha256Hex(body)].join('\n');
  const scope = `${day}/${AWS_REGION}/sts/aws4_request`;
  const toSign = ['AWS4-HMAC-SHA256', amzDate, scope, await sha256Hex(canonical)].join('\n');
  let key = await hmac(`AWS4${secret}`, day);
  for (const part of [AWS_REGION, 'sts', 'aws4_request']) key = await hmac(key, part);
  const signature = hex(await hmac(key, toSign));
  return { 'content-type': type, 'x-amz-date': amzDate, Authorization: `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}` };
}

/**
 * An AWS access key pair: STS GetCallerIdentity (needs no permission). 200 ok; InvalidClientTokenId / SignatureDoesNotMatch /
 * ExpiredToken (403) = revoked; anything else is unknown. Long-lived IAM keys carry no expiry.
 */
export async function probeAws(accessKeyId: string, secret: string, fetcher: Fetcher = fetch, now: Date = new Date()): Promise<ProbeResult> {
  const body = 'Action=GetCallerIdentity&Version=2011-06-15';
  const response = await call(fetcher, `https://${AWS_STS_HOST}/`, { method: 'POST', headers: await signStsRequest(accessKeyId.trim(), secret.trim(), body, now), body });
  if (!response) return unknown;
  if (response.ok) return { status: 'ok', expiresMs: null };
  if (response.status !== 403) return unknown;
  const text = await response.text().catch(() => '');
  return /InvalidClientTokenId|SignatureDoesNotMatch|ExpiredToken/.test(text) ? { status: 'revoked', expiresMs: null } : unknown;
}
