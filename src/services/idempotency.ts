// Idempotency keys (RT-0367): a repeated write with the same key returns the first result instead of a second record.
import { AppError, invalid, nowIso, type Env } from '../env';

const KEY = /^[A-Za-z0-9_.:-]{8,128}$/;
/** How long a key is remembered; older rows are pruned on the next keyed write. */
export const IDEMPOTENCY_TTL_MS = 24 * 3600_000;

/** JSON with object keys sorted at every level, so the same payload always hashes the same. */
function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map((item) => (item === undefined ? 'null' : stableJson(item))).join(',')}]`;
  if (value && typeof value === 'object') {
    const entries = Object.keys(value as Record<string, unknown>).sort()
      .filter((name) => (value as Record<string, unknown>)[name] !== undefined)
      .map((name) => `${JSON.stringify(name)}:${stableJson((value as Record<string, unknown>)[name])}`);
    return `{${entries.join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * Runs `run` at most once per (scope, key). Without a key it simply runs. With one, the first call reserves the key,
 * runs and stores the result; a repeat with the same payload gets that result back, a repeat while the first is still
 * running gets 409, and the same key with another payload gets 422. A failed run releases the key so a retry can run.
 * Limit: if the work succeeds but storing its result fails, the row stays 'pending', so a retry with that key gets 409
 * until the row is pruned after 24 h (the work itself is not repeated).
 */
export async function withIdempotency<T>(
  env: Env, scope: string, key: string | undefined, payload: unknown, run: () => Promise<T>,
): Promise<T> {
  if (key === undefined || key === null || key === '') return run();
  if (typeof key !== 'string' || !KEY.test(key)) {
    throw invalid('Idempotency key phải dài 8–128 ký tự, chỉ gồm chữ, số và _ . : -', { idempotency_key: 'invalid' });
  }
  const db = env.DB;
  const hash = await sha256Hex(stableJson(payload));
  await db.prepare('DELETE FROM idempotency_keys WHERE created_at < ?').bind(new Date(Date.now() - IDEMPOTENCY_TTL_MS).toISOString()).run();
  const reserved = await db.prepare(
    `INSERT INTO idempotency_keys (scope, key, request_hash, status, created_at) VALUES (?, ?, ?, 'pending', ?)
     ON CONFLICT (scope, key) DO NOTHING`,
  ).bind(scope, key, hash, nowIso()).run();
  if (!reserved.meta.changes) {
    const row = await db.prepare('SELECT request_hash, response, status FROM idempotency_keys WHERE scope = ? AND key = ?')
      .bind(scope, key).first<{ request_hash: string; response: string; status: string }>();
    if (!row) throw new AppError(409, 'IDEMPOTENCY_IN_PROGRESS', 'Yêu cầu với khóa này đang xử lý, vui lòng thử lại sau.');
    if (row.request_hash !== hash) {
      throw new AppError(422, 'IDEMPOTENCY_MISMATCH', 'Khóa idempotency này đã được dùng cho một nội dung khác.');
    }
    if (row.status !== 'done') throw new AppError(409, 'IDEMPOTENCY_IN_PROGRESS', 'Yêu cầu với khóa này đang xử lý, vui lòng thử lại sau.');
    return JSON.parse(row.response) as T;
  }
  let result: T;
  try {
    result = await run();
  } catch (error) {
    try {
      await db.prepare("DELETE FROM idempotency_keys WHERE scope = ? AND key = ? AND status = 'pending'").bind(scope, key).run();
    } catch (releaseError) {
      // The key stays pending (409 until pruned); the caller still gets the error of the work itself.
      console.error(JSON.stringify({ event: 'idempotency_release_failed', scope, error: String(releaseError) }));
    }
    throw error;
  }
  await db.prepare("UPDATE idempotency_keys SET response = ?, status = 'done' WHERE scope = ? AND key = ?")
    .bind(JSON.stringify(result ?? null), scope, key).run();
  return result;
}
