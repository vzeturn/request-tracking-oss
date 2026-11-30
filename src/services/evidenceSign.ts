import type { Env } from '../env';

/**
 * Signing of evidence bundles (RT-0517, ADR 0075). A bundle is an in-toto Statement v1 wrapped in a DSSE envelope and
 * signed with the hub's Ed25519 key (secret EVIDENCE_SIGNING_KEY, a private JWK). Anyone can check a bundle against
 * the public key published at /.well-known/rt-evidence-keys.json, with standard tools (cosign, in-toto) or the page
 * /evidence/:id, which verifies in the browser.
 */

export const IN_TOTO_PAYLOAD_TYPE = 'application/vnd.in-toto+json';
export const STATEMENT_TYPE = 'https://in-toto.io/Statement/v1';

export interface DsseEnvelope {
  payloadType: string;
  /** Base64 of the exact payload bytes that were signed (through PAE). */
  payload: string;
  signatures: Array<{ keyid: string; sig: string }>;
}

export interface PublicJwk { kty: 'OKP'; crv: 'Ed25519'; x: string; kid: string; alg: 'EdDSA'; use: 'sig' }

export interface Signer {
  keyId: string;
  publicJwk: PublicJwk;
  sign: (bytes: Uint8Array) => Promise<Uint8Array>;
}

export interface SignedStatement { envelope: DsseEnvelope; digest: string; keyId: string }

const encoder = new TextEncoder();
const ED25519 = { name: 'Ed25519' } as const;

export function toBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

export function fromBase64(value: string): Uint8Array {
  const normal = value.replace(/-/g, '+').replace(/_/g, '/');
  const binary = atob(normal + '='.repeat((4 - (normal.length % 4)) % 4));
  return Uint8Array.from(binary, (c) => c.charCodeAt(0));
}

export async function sha256Hex(data: Uint8Array | ArrayBuffer | string): Promise<string> {
  const bytes = typeof data === 'string' ? encoder.encode(data) : data;
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return [...hash].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** DSSE pre-authentication encoding: what is really signed, so the type cannot be swapped under the signature. */
export function pae(payloadType: string, payload: Uint8Array): Uint8Array {
  const head = encoder.encode(`DSSEv1 ${encoder.encode(payloadType).length} ${payloadType} ${payload.length} `);
  const out = new Uint8Array(head.length + payload.length);
  out.set(head);
  out.set(payload, head.length);
  return out;
}

/** The key id: the first 16 hex characters of sha256 over the public key bytes, prefixed so it reads as ours. */
export async function keyIdOf(x: string): Promise<string> {
  return `rt-evidence-${(await sha256Hex(fromBase64(x))).slice(0, 16)}`;
}

let cached: { secret: string; signer: Promise<Signer> } | null = null;

async function buildSigner(secret: string): Promise<Signer> {
  let jwk: { kty?: string; crv?: string; d?: string; x?: string };
  try {
    jwk = JSON.parse(secret) as typeof jwk;
  } catch {
    throw new Error('EVIDENCE_SIGNING_KEY is not a JSON Web Key.');
  }
  if (jwk.kty !== 'OKP' || jwk.crv !== 'Ed25519' || !jwk.d || !jwk.x) throw new Error('EVIDENCE_SIGNING_KEY must be an Ed25519 private JWK (kty OKP, crv Ed25519, d, x).');
  const key = await crypto.subtle.importKey('jwk', { kty: 'OKP', crv: 'Ed25519', d: jwk.d, x: jwk.x }, ED25519, false, ['sign']);
  const keyId = await keyIdOf(jwk.x);
  return {
    keyId,
    publicJwk: { kty: 'OKP', crv: 'Ed25519', x: jwk.x, kid: keyId, alg: 'EdDSA', use: 'sig' },
    sign: async (bytes) => new Uint8Array(await crypto.subtle.sign(ED25519, key, bytes)),
  };
}

/** The hub's signer, or null when no key is configured (tests, local dev). A broken key is an error, not "off". */
export async function loadSigner(env: Env): Promise<Signer | null> {
  const secret = env.EVIDENCE_SIGNING_KEY?.trim();
  if (!secret) return null;
  if (cached?.secret === secret) return cached.signer;
  const signer = buildSigner(secret);
  cached = { secret, signer };
  // A failed import is not kept: the next call reports the same error instead of a stale rejection.
  signer.catch(() => { if (cached?.secret === secret) cached = null; });
  return signer;
}

/** Signs a Statement; the digest is sha256 over the payload bytes, the same bytes the envelope carries. */
export async function signStatement(signer: Signer, statement: unknown): Promise<SignedStatement> {
  const payload = encoder.encode(JSON.stringify(statement));
  const sig = await signer.sign(pae(IN_TOTO_PAYLOAD_TYPE, payload));
  return {
    envelope: { payloadType: IN_TOTO_PAYLOAD_TYPE, payload: toBase64(payload), signatures: [{ keyid: signer.keyId, sig: toBase64(sig) }] },
    digest: await sha256Hex(payload),
    keyId: signer.keyId,
  };
}

/** True when one signature of the envelope is a valid Ed25519 signature by `key` over the PAE of its payload. */
export async function verifyEnvelope(envelope: DsseEnvelope, key: Pick<PublicJwk, 'x' | 'kid'>): Promise<boolean> {
  const publicKey = await crypto.subtle.importKey('jwk', { kty: 'OKP', crv: 'Ed25519', x: key.x }, ED25519, false, ['verify']);
  const message = pae(envelope.payloadType, fromBase64(envelope.payload));
  for (const s of envelope.signatures) {
    if (s.keyid !== key.kid) continue;
    if (await crypto.subtle.verify(ED25519, publicKey, fromBase64(s.sig), message)) return true;
  }
  return false;
}

export function decodePayload(envelope: DsseEnvelope): unknown {
  return JSON.parse(new TextDecoder().decode(fromBase64(envelope.payload)));
}
