import type { Env } from '../env';

/**
 * Consecutive-failure pause (owner 2026-11-28): a key slot whose calls fail FAIL_LIMIT times in a row is paused for
 * PAUSE_MS (24 h). State lives in the settings table so every Worker isolate sees it: `ai_key_fail_<slot>` counts the
 * streak (a streak older than STREAK_WINDOW_MS starts again), `ai_key_pause_<slot>` holds the pause end (epoch ms).
 */
export const FAIL_LIMIT = 5;
export const PAUSE_MS = 24 * 3600_000;
export const STREAK_WINDOW_MS = 3600_000;

/** Statuses that blame the key or its service (not a bad request): auth, billing, rate limit, server errors. */
export const isKeyFailure = (status: number): boolean => status === 401 || status === 402 || status === 403 || status === 429 || status >= 500;

/** Slots that streaked in this isolate, so a success only touches the database when there is something to clear. */
const streaking = new Set<number>();

/** Slots currently paused, each with the epoch ms the pause ends. */
export async function pausedSlots(env: Env, now: number): Promise<Map<number, number>> {
  const { results } = await env.DB.prepare("SELECT key, value FROM settings WHERE key LIKE 'ai_key_pause_%'").all<{ key: string; value: string }>();
  const paused = new Map<number, number>();
  for (const row of results) {
    const until = Number(row.value);
    const slot = Number(row.key.slice('ai_key_pause_'.length));
    if (Number.isFinite(until) && until > now && Number.isInteger(slot)) paused.set(slot, until);
  }
  return paused;
}

/** Records one call's outcome for a slot; the FAIL_LIMIT-th failure in a row pauses it. */
export async function recordKeyOutcome(env: Env, slot: number, failed: boolean, now: number): Promise<void> {
  const failKey = `ai_key_fail_${slot}`;
  if (!failed) {
    if (!streaking.delete(slot)) return;
    await env.DB.prepare('DELETE FROM settings WHERE key = ?').bind(failKey).run();
    return;
  }
  streaking.add(slot);
  const at = new Date(now).toISOString();
  const since = new Date(now - STREAK_WINDOW_MS).toISOString();
  const count = await env.DB.prepare(
    `INSERT INTO settings (key, value, updated_at) VALUES (?, '1', ?)
     ON CONFLICT(key) DO UPDATE SET value = CASE WHEN settings.updated_at >= ? THEN CAST(settings.value AS INTEGER) + 1 ELSE 1 END,
                                    updated_at = excluded.updated_at
     RETURNING CAST(value AS INTEGER) AS n`,
  ).bind(failKey, at, since).first<number>('n');
  if ((count ?? 0) < FAIL_LIMIT) return;
  const until = now + PAUSE_MS;
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    ).bind(`ai_key_pause_${slot}`, String(until), at),
    env.DB.prepare('DELETE FROM settings WHERE key = ?').bind(failKey),
  ]);
  streaking.delete(slot);
  console.warn(JSON.stringify({ event: 'ai_key_paused', slot, failures: count, pause_ms: PAUSE_MS, until: new Date(until).toISOString() }));
}
