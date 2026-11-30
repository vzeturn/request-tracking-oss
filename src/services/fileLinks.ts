import type { Env } from '../env';

/**
 * Signed links to a request's pictures, for readers that can't sign in (RT-0148). Discord request cards were retired
 * (ADR 0116) but their old messages still point at /f, so the door stays. A link names one attachment and is valid only
 * with its signature, so ids can't be walked; only pictures of a request itself are served (never comment files,
 * internal or drafts). Without FILE_LINK_SECRET nothing is served.
 */

const IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];

/** A short URL-safe HMAC of `message`; every signed link of this Worker is built on it. */
export async function signText(secret: string, message: string): Promise<string> {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(message)));
  return btoa(String.fromCharCode(...mac.slice(0, 18))).replace(/\+/g, '-').replace(/\//g, '_');
}

const sign = (secret: string, id: string): Promise<string> => signText(secret, `file:${id}`);

/** Serves a picture for a valid signed link; anything else is a plain 404 that says nothing about the file. */
export async function openSignedFile(env: Env, id: string, signature: string): Promise<Response> {
  const missing = new Response('Not found', { status: 404 });
  if (!env.FILE_LINK_SECRET || signature !== await sign(env.FILE_LINK_SECRET, id)) return missing;
  const row = await env.DB.prepare(
    `SELECT r2_key, content_type FROM attachments WHERE id = ? AND comment_id IS NULL AND draft = 0 AND request_id IS NOT NULL`,
  ).bind(id).first<{ r2_key: string; content_type: string }>();
  if (!row || !IMAGE_TYPES.includes(row.content_type)) return missing;
  const object = await env.FILES.get(row.r2_key);
  if (!object) return missing;
  return new Response(object.body, {
    headers: {
      'Content-Type': row.content_type,
      'Content-Length': String(object.size),
      'Cache-Control': 'public, max-age=86400',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; sandbox",
    },
  });
}
