/**
 * The hub mints a per-app Fly deploy token itself (RT-0485), so a request that needs FLY_API_TOKEN_<APP> does not wait
 * for the iMac. Fly tokens are macaroons (github.com/superfly/macaroon): anyone holding one may add a caveat that narrows
 * it, offline, by chaining the tail signature: tail' = HMAC-SHA256(key = tail, msg = msgpack(CaveatSet{caveat})).
 * `flyctl tokens create deploy` needs a user token; with an org token (FLY_ORG_TOKEN in the kits) the hub instead adds the
 * very caveat a deploy token carries (checked against `flyctl tokens debug` of a real one):
 *
 *   IfPresent{ ifs: [Apps{<app id>: rwcdC}, FeatureSet{builder: rwcdC, wg: rwcdC}], else: r }
 *
 * The result is accepted by Fly like `flyctl tokens attenuate` output (byte for byte the same); it can deploy and manage
 * that one app, use the builder and WireGuard, and only read the rest of the organization. Discharge tokens (the
 * 3rd-party parts after the comma) are bound to the permission token's nonce, not its tail, so they are kept as they are.
 */

const PERMISSION_LOCATION = 'https://api.fly.io/v1';
const FLY_GRAPHQL = 'https://api.fly.io/graphql';
const PREFIX = 'fm2_';

/** Caveat type numbers of superfly/macaroon (resource_set / flyio caveats). */
const CAV_APPS = 3;
const CAV_FEATURE_SET = 5;
const CAV_IF_PRESENT = 13;
/** Action masks: r=1 w=2 c=4 d=8 C(ontrol)=16. */
const ALL = 0x1f;
const READ = 0x01;

export type Fetcher = (input: string, init?: RequestInit) => Promise<Response>;

/** The Fly app a kit name asks a deploy token for: FLY_API_TOKEN_SHOP_API -> shop-api. */
export function flyAppOf(name: string): string | null {
  const match = /^FLY_API_TOKEN_([A-Z0-9][A-Z0-9_]*[A-Z0-9])$/.exec(name);
  return match ? match[1]!.toLowerCase().replace(/_/g, '-') : null;
}

const b64decode = (text: string): Uint8Array => Uint8Array.from(atob(text), (c) => c.charCodeAt(0));
const b64encode = (bytes: Uint8Array): string => btoa(Array.from(bytes, (b) => String.fromCharCode(b)).join(''));

/** "FlyV1 fm2_a,fm2_b" -> [a, b] (msgpack bytes of each macaroon). */
export function decodeHeader(header: string): Uint8Array[] {
  const body = header.trim().replace(/^FlyV1\s+/, '');
  return body.split(',').map((part) => {
    const token = part.trim();
    if (!token.startsWith(PREFIX)) throw new Error('not a Fly macaroon token');
    return b64decode(token.slice(PREFIX.length));
  });
}

export const encodeHeader = (parts: Uint8Array[]): string => `FlyV1 ${parts.map((p) => PREFIX + b64encode(p)).join(',')}`;

// --- the small msgpack subset macaroons use -------------------------------------------------------------------------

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

/** Position right after the value that starts at `pos`. */
export function skip(buf: Uint8Array, pos: number): number {
  const b = buf[pos];
  if (b === undefined) throw new Error('truncated msgpack');
  if (b <= 0x7f || b >= 0xe0 || b === 0xc0 || b === 0xc2 || b === 0xc3) return pos + 1;
  if ((b & 0xe0) === 0xa0) return pos + 1 + (b & 0x1f);
  if ((b & 0xf0) === 0x90 || b === 0xdc || b === 0xdd) {
    const [n, at] = arrayHeader(buf, pos);
    let p = at;
    for (let i = 0; i < n; i += 1) p = skip(buf, p);
    return p;
  }
  if ((b & 0xf0) === 0x80 || b === 0xde || b === 0xdf) {
    const [n, at] = (b & 0xf0) === 0x80 ? [b & 0x0f, pos + 1] : b === 0xde ? [u(buf, pos + 1, 2), pos + 3] : [u(buf, pos + 1, 4), pos + 5];
    let p = at;
    for (let i = 0; i < 2 * n; i += 1) p = skip(buf, p);
    return p;
  }
  switch (b) {
    case 0xc4: case 0xd9: return pos + 2 + u(buf, pos + 1, 1);
    case 0xc5: case 0xda: return pos + 3 + u(buf, pos + 1, 2);
    case 0xc6: case 0xdb: return pos + 5 + u(buf, pos + 1, 4);
    case 0xcc: case 0xd0: return pos + 2;
    case 0xcd: case 0xd1: return pos + 3;
    case 0xce: case 0xd2: case 0xca: return pos + 5;
    case 0xcf: case 0xd3: case 0xcb: return pos + 9;
    default: throw new Error(`unsupported msgpack byte 0x${b.toString(16)} at ${pos}`);
  }
}

function strAt(buf: Uint8Array, pos: number): string {
  const b = buf[pos]!;
  const [len, at] = (b & 0xe0) === 0xa0 ? [b & 0x1f, pos + 1] : b === 0xd9 ? [u(buf, pos + 1, 1), pos + 2] : b === 0xda ? [u(buf, pos + 1, 2), pos + 3] : [-1, 0];
  if (len < 0) throw new Error('msgpack string expected');
  return new TextDecoder().decode(buf.subarray(at, at + len));
}

/** Minimal unsigned int, as Go's msgpack EncodeUint writes it. */
export function encUint(n: number): number[] {
  if (!Number.isSafeInteger(n) || n < 0) throw new Error('uint out of range');
  if (n <= 0x7f) return [n];
  if (n <= 0xff) return [0xcc, n];
  if (n <= 0xffff) return [0xcd, n >> 8, n & 0xff];
  if (n <= 0xffffffff) return [0xce, (n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff];
  const hi = Math.floor(n / 2 ** 32);
  const lo = n >>> 0;
  return [0xcf, (hi >>> 24) & 0xff, (hi >>> 16) & 0xff, (hi >>> 8) & 0xff, hi & 0xff, (lo >>> 24) & 0xff, (lo >>> 16) & 0xff, (lo >>> 8) & 0xff, lo & 0xff];
}

const encStr = (s: string): number[] => {
  const bytes = [...new TextEncoder().encode(s)];
  if (bytes.length > 31) throw new Error('string too long for fixstr');
  return [0xa0 | bytes.length, ...bytes];
};

const arrayHead = (n: number): number[] => (n < 16 ? [0x90 | n] : [0xdc, n >> 8, n & 0xff]);

/** One caveat as it sits in a CaveatSet: [type, body]; the deploy-token restriction to `appId`. */
export function deployCaveat(appId: number): Uint8Array {
  const apps = [0x91, 0x81, ...encUint(appId), ALL];
  const features = [0x91, 0x82, ...encStr('builder'), ALL, ...encStr('wg'), ALL];
  const ifs = [0x94, CAV_APPS, ...apps, CAV_FEATURE_SET, ...features];
  return Uint8Array.from([CAV_IF_PRESENT, 0x92, ...ifs, READ]);
}

async function hmac(key: Uint8Array, data: Uint8Array): Promise<Uint8Array> {
  const k = await crypto.subtle.importKey('raw', key, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await crypto.subtle.sign('HMAC', k, data));
}

/**
 * Adds one first-party caveat (`caveat` = [type, body] bytes) to a macaroon: [nonce, location, caveats, tail].
 * Refuses a finalized proof and anything that does not end in a 32-byte tail.
 */
export async function addCaveat(mac: Uint8Array, caveat: Uint8Array): Promise<Uint8Array> {
  const [fields, first] = arrayHeader(mac, 0);
  if (fields !== 4) throw new Error('macaroon must have 4 fields');
  const [nonceLen, nonceAt] = arrayHeader(mac, first);
  if (nonceLen !== 3) throw new Error('bad macaroon nonce');
  const proofAt = skip(mac, skip(mac, nonceAt));
  if (mac[proofAt] !== 0xc2) throw new Error('cannot attenuate a proof macaroon');
  const locationAt = skip(mac, first);
  const caveatsAt = skip(mac, locationAt);
  const [count, cavStart] = arrayHeader(mac, caveatsAt);
  if (count % 2 !== 0) throw new Error('bad caveat container');
  const tailAt = skip(mac, caveatsAt);
  if (mac[tailAt] !== 0xc4 || mac[tailAt + 1] !== 32 || tailAt + 34 !== mac.length) throw new Error('bad macaroon tail');
  const tail = mac.subarray(tailAt + 2);
  const next = await hmac(tail, Uint8Array.from([0x92, ...caveat]));
  return Uint8Array.from([
    ...mac.subarray(0, caveatsAt), ...arrayHead(count + 2), ...mac.subarray(cavStart, tailAt), ...caveat,
    0xc4, 32, ...next,
  ]);
}

/** `header` narrowed with `caveat` on its permission macaroon(s); discharge macaroons are kept as they are. */
export async function attenuate(header: string, caveat: Uint8Array): Promise<string> {
  const parts = decodeHeader(header);
  let touched = 0;
  const out: Uint8Array[] = [];
  for (const part of parts) {
    const [, first] = arrayHeader(part, 0);
    const location = strAt(part, skip(part, first));
    if (location === PERMISSION_LOCATION) {
      out.push(await addCaveat(part, caveat));
      touched += 1;
    } else {
      out.push(part);
    }
  }
  if (touched === 0) throw new Error('no permission macaroon in token');
  return encodeHeader(out);
}

const authHeader = (token: string) => {
  const t = token.trim();
  if (t.startsWith('FlyV1 ')) return t;
  return t.startsWith(PREFIX) ? `FlyV1 ${t}` : `Bearer ${t}`;
};

/** The numeric id of `app` as seen by `orgToken`, or null when that token's organization does not hold it. */
export async function appNumericId(orgToken: string, app: string, fetcher: Fetcher = fetch): Promise<number | null> {
  const response = await fetcher(FLY_GRAPHQL, {
    method: 'POST',
    headers: { Authorization: authHeader(orgToken), 'content-type': 'application/json' },
    body: JSON.stringify({ query: 'query($name: String!) { app(name: $name) { internalNumericId } }', variables: { name: app } }),
  });
  if (!response.ok) return null;
  const body = await response.json() as { data?: { app?: { internalNumericId?: number | string } | null } };
  const id = Number(body.data?.app?.internalNumericId);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

/** A deploy token for `app` cut from the first of `orgTokens` whose organization holds the app, or null. */
export async function mintDeployToken(orgTokens: string[], app: string, fetcher: Fetcher = fetch): Promise<string | null> {
  for (const orgToken of orgTokens) {
    try {
      const id = await appNumericId(orgToken, app, fetcher);
      if (id === null) continue;
      return await attenuate(orgToken, deployCaveat(id));
    } catch (error) {
      console.warn(JSON.stringify({ event: 'fly_mint_failed', app, error: String(error) }));
    }
  }
  return null;
}
