import { AppError, type Env } from '../env';

/**
 * The ops vault (ADR 0027): a project's admin console token, encrypted with AES-GCM under the Worker secret
 * OPS_VAULT_KEY (base64 of 32 bytes). The project id is bound as associated data, so a cipher copied onto another
 * project does not open. Plain tokens leave this module only towards the Messages API call.
 */

const IV_BYTES = 12;

export const vaultMissing = (): AppError =>
  new AppError(503, 'VAULT_NOT_CONFIGURED', 'Hub chưa có khoá két OPS_VAULT_KEY nên chưa nhận bàn giao khoá quản trị. Chủ dự án cần cấu hình khoá này trước.');

const toBase64 = (bytes: Uint8Array): string => {
  let text = '';
  for (const byte of bytes) text += String.fromCharCode(byte);
  return btoa(text);
};

const fromBase64 = (value: string): Uint8Array => Uint8Array.from(atob(value), (c) => c.charCodeAt(0));

/** True when the vault key is set and well formed. */
export function vaultReady(env: Env): boolean {
  try {
    return fromBase64(env.OPS_VAULT_KEY ?? '').length === 32;
  } catch (error) {
    console.error(JSON.stringify({ event: 'ops_vault_key_unreadable', error: String(error) }));
    return false;
  }
}

async function vaultKey(env: Env): Promise<CryptoKey> {
  if (!vaultReady(env)) throw vaultMissing();
  return crypto.subtle.importKey('raw', fromBase64(env.OPS_VAULT_KEY!), { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
}

/** base64(iv || ciphertext+tag). */
export async function sealToken(env: Env, projectId: string, token: string): Promise<string> {
  const key = await vaultKey(env);
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const sealed = new Uint8Array(await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: new TextEncoder().encode(projectId) }, key, new TextEncoder().encode(token),
  ));
  const out = new Uint8Array(IV_BYTES + sealed.length);
  out.set(iv);
  out.set(sealed, IV_BYTES);
  return toBase64(out);
}

export async function openToken(env: Env, projectId: string, cipher: string): Promise<string> {
  const key = await vaultKey(env);
  const bytes = fromBase64(cipher);
  const plain = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: bytes.slice(0, IV_BYTES), additionalData: new TextEncoder().encode(projectId) }, key, bytes.slice(IV_BYTES),
  );
  return new TextDecoder().decode(plain);
}

/** Last 4 hex digits of the token's SHA-256: enough to tell two handovers apart, useless for guessing the token. */
export async function fingerprint(token: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token)));
  return [...digest.slice(-2)].map((b) => b.toString(16).padStart(2, '0')).join('');
}
