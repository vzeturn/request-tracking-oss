import type { Env } from '../env';

export async function getSetting(env: Env, key: string): Promise<string> {
  return (await env.DB.prepare('SELECT value FROM settings WHERE key = ?').bind(key).first<string>('value')) ?? '';
}

/** Writes a setting; returns false when it already held that value, so a caller can act once per change. */
export async function setSetting(env: Env, key: string, value: string, at: string): Promise<boolean> {
  const result = await env.DB.prepare(
    `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at WHERE settings.value <> excluded.value`,
  ).bind(key, value, at).run();
  return (result.meta.changes ?? 0) > 0;
}
