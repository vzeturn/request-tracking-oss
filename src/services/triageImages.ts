import type { Env } from '../env';
import type { TriageImage } from '../ai/triager';

/**
 * The pictures the pre-review looks at (RT-0148): a screenshot often says more than the description. Only pictures of
 * the request itself and of public comments, never internal ones; capped in number and size so a reading stays cheap
 * (an image costs roughly 1,500 input tokens at most once the API scales it down).
 */
export const MAX_IMAGES = 4;
/** The API takes up to 5 MB per image after base64 encoding; larger ones are skipped, not shrunk. */
export const MAX_IMAGE_BYTES = 3_500_000;
export const IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'] as const;

export function base64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

export interface LoadedImages { images: TriageImage[]; skipped: number }

export interface ImageOptions {
  /** Prefer pictures of comments posted since then (the work), newest first; default: the request's own pictures first. */
  since?: string;
  /** Names the log event of a missing file. */
  purpose?: 'triage' | 'accept';
  /** How many pictures at most; default MAX_IMAGES. */
  max?: number;
}

/** The pre-review's pictures: the request's own first, then those of public comments, oldest first. */
export const loadTriageImages = (env: Env, requestId: number): Promise<LoadedImages> => loadImages(env, requestId);

/** Up to four (or `max`) public, non-draft pictures of a request (never those of internal comments). */
export async function loadImages(env: Env, requestId: number, options: ImageOptions = {}): Promise<LoadedImages> {
  const order = options.since !== undefined
    ? 'CASE WHEN c.created_at >= ? THEN 0 ELSE 1 END, c.created_at DESC, a.created_at DESC, a.id'
    : 'a.comment_id IS NOT NULL, a.created_at, a.id';
  const rows = await env.DB.prepare(
    `SELECT a.filename, a.content_type, a.size, a.r2_key FROM attachments a LEFT JOIN comments c ON c.id = a.comment_id
     WHERE a.request_id = ? AND a.draft = 0 AND (a.comment_id IS NULL OR c.internal = 0)
       AND a.content_type IN (${IMAGE_TYPES.map(() => '?').join(', ')}) ORDER BY ${order}`,
  ).bind(requestId, ...IMAGE_TYPES, ...(options.since !== undefined ? [options.since] : []))
    .all<{ filename: string; content_type: TriageImage['mediaType']; size: number; r2_key: string }>();
  const images: TriageImage[] = [];
  let skipped = 0;
  for (const row of rows.results) {
    if (images.length >= (options.max ?? MAX_IMAGES) || row.size > MAX_IMAGE_BYTES) { skipped += 1; continue; }
    const object = await env.FILES.get(row.r2_key);
    if (!object) {
      console.warn(JSON.stringify({ event: `${options.purpose ?? 'triage'}_image_missing`, request: requestId, file: row.filename }));
      skipped += 1;
      continue;
    }
    images.push({ name: row.filename, mediaType: row.content_type, data: base64(new Uint8Array(await object.arrayBuffer())) });
  }
  return { images, skipped };
}
