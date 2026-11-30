// RFC 6238 TOTP (SHA-1, 30 s, 6 digits) for a demo test account's second factor (RT-1407). The secret is never printed.
import { createHmac } from 'node:crypto';

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function base32Decode(text) {
  let bits = '';
  for (const c of text.replace(/[\s=]+/g, '').toUpperCase()) {
    const v = ALPHABET.indexOf(c);
    if (v < 0) throw new Error('TOTP secret is not base32.');
    bits += v.toString(2).padStart(5, '0');
  }
  return Buffer.from((bits.match(/.{8}/g) ?? []).map((b) => parseInt(b, 2)));
}

export function totp(secret, now = Date.now(), step = 30, digits = 6) {
  const key = typeof secret === 'string' ? base32Decode(secret) : secret;
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(now / 1000 / step)));
  const h = createHmac('sha1', key).update(counter).digest();
  const o = h[h.length - 1] & 15;
  return String((h.readUInt32BE(o) & 0x7fffffff) % 10 ** digits).padStart(digits, '0');
}

/** Milliseconds until the next 30 s window: a second sign-in waits so a server that refuses a reused code accepts it. */
export const msToNextWindow = (now = Date.now(), step = 30) => step * 1000 - (now % (step * 1000));
