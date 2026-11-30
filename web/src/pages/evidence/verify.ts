/**
 * In-browser check of a signed evidence bundle (RT-0517): the page does not trust the server's word, it re-verifies the
 * Ed25519 signature over the DSSE pre-authentication encoding and the payload digest with WebCrypto.
 */

export interface Envelope { payloadType: string; payload: string; signatures: Array<{ keyid: string; sig: string }> }
export interface PublicKey { x: string; kid: string }
export type BrowserCheck = 'pass' | 'fail' | 'unsupported';

const encoder = new TextEncoder();

export function fromBase64(value: string): Uint8Array {
  const normal = value.replace(/-/g, '+').replace(/_/g, '/');
  const binary = atob(normal + '='.repeat((4 - (normal.length % 4)) % 4));
  return Uint8Array.from(binary, (c) => c.charCodeAt(0));
}

export function pae(payloadType: string, payload: Uint8Array): Uint8Array {
  const head = encoder.encode(`DSSEv1 ${encoder.encode(payloadType).length} ${payloadType} ${payload.length} `);
  const out = new Uint8Array(head.length + payload.length);
  out.set(head);
  out.set(payload, head.length);
  return out;
}

export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes as BufferSource));
  return [...hash].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** pass/fail for the signature by `key`; unsupported when this browser has no Ed25519 in WebCrypto. */
export async function verifyInBrowser(envelope: Envelope, key: PublicKey): Promise<BrowserCheck> {
  let publicKey: CryptoKey;
  try {
    publicKey = await crypto.subtle.importKey('jwk', { kty: 'OKP', crv: 'Ed25519', x: key.x }, { name: 'Ed25519' }, false, ['verify']);
  } catch (error) {
    if (error instanceof DOMException && error.name === 'NotSupportedError') return 'unsupported';
    throw error;
  }
  const message = pae(envelope.payloadType, fromBase64(envelope.payload));
  for (const s of envelope.signatures) {
    if (s.keyid !== key.kid) continue;
    if (await crypto.subtle.verify({ name: 'Ed25519' }, publicKey, fromBase64(s.sig) as BufferSource, message as BufferSource)) return 'pass';
  }
  return 'fail';
}
