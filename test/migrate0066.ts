// Applies migration 0066 on a test database until test/d1.ts lists it (that file belongs to another change).
import { readFileSync } from 'node:fs';
import type { Env } from '../src/env';

type Raw = { raw: { exec: (sql: string) => void; prepare: (sql: string) => { all: () => { name: string }[] } } };

export function withAiUsage(env: Env): Env {
  const raw = (env.DB as unknown as Raw).raw;
  const migrated = raw.prepare('PRAGMA table_info(cost_runs)').all().some((c) => c.name === 'ai_measured_vnd');
  if (!migrated) raw.exec(readFileSync(new URL('../migrations/0066_ai_session_usage.sql', import.meta.url), 'utf8'));
  return env;
}
