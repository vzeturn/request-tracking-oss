import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '../src/env';
import { DEADLINE_MS, DRILL_PROJECT, OVERDUE_PREFIX, TITLE_PREFIX, runBackupDrillWeekly } from '../src/services/backupDrillWeekly';
import { testEnv } from './d1';

/**
 * RT-1547: D1 refuses a LIKE/GLOB pattern longer than 50 bytes ("LIKE or GLOB pattern too complex"); node:sqlite does not,
 * so the fake D1 is wrapped to refuse the same way. The drill's title prefix is 53 bytes of UTF-8.
 */

const MON_0230 = Date.parse('2026-11-29T19:30:00Z'); // Monday 02:30 Vietnam, ISO week 2026-W49
const LIKE_MAX_BYTES = 50;

type Stmt = {
  bind: (...params: unknown[]) => Stmt; first: (column?: string) => Promise<unknown>; all: () => Promise<unknown>; run: () => Promise<unknown>;
  /** The fake D1's batch runs statements through exec. */
  exec: () => unknown;
};

/** Wraps env.DB so a statement fails like D1 does: on a LIKE/GLOB bound to a pattern over 50 bytes, or when `fail` matches its SQL. */
function d1Limits(env: Env, fail?: RegExp): void {
  const db = env.DB as unknown as { prepare: (sql: string) => Stmt };
  const prepare = db.prepare.bind(db);
  const guard = (sql: string, stmt: Stmt, params: unknown[]): Stmt => {
    const refuse = (): Error | null => {
      if (fail?.test(sql)) return new Error('D1_ERROR: injected failure', { cause: new Error('SQLITE_ERROR: injected') });
      const long = params.some((p) => typeof p === 'string' && Buffer.byteLength(p) > LIKE_MAX_BYTES);
      return /\b(LIKE|GLOB)\b/i.test(sql) && long ? new Error('D1_ERROR: LIKE or GLOB pattern too complex: SQLITE_ERROR') : null;
    };
    const run = <T>(work: () => Promise<T>): Promise<T> => { const error = refuse(); return error ? Promise.reject(error) : work(); };
    return {
      bind: (...next: unknown[]) => guard(sql, stmt.bind(...next), next),
      first: (column?: string) => run(() => stmt.first(column)),
      all: () => run(() => stmt.all()),
      run: () => run(() => stmt.run()),
      exec: () => { const error = refuse(); if (error) throw error; return stmt.exec(); },
    };
  };
  db.prepare = (sql: string) => guard(sql, prepare(sql), []);
}

async function setup(fail?: RegExp) {
  const env = testEnv();
  await env.DB.prepare(`INSERT OR IGNORE INTO projects (id, name, org, description, repo_path, cost_project_id, active, sort, created_at)
    VALUES (?, ?, 'sr', '', '', NULL, 1, 100, '2026-11-01T00:00:00.000Z')`).bind(DRILL_PROJECT, DRILL_PROJECT).run();
  d1Limits(env, fail);
  const raw = (env.DB as unknown as { raw: { prepare: (sql: string) => { all: (...p: unknown[]) => unknown[] } } }).raw;
  const titled = (prefix: string) => raw.prepare('SELECT id, title, priority, created_at FROM requests WHERE substr(title, 1, ?) = ? ORDER BY id')
    .all([...prefix].length, prefix) as Array<{ id: number; title: string; priority: string; created_at: string }>;
  return { env, drills: () => titled(TITLE_PREFIX), alerts: () => titled(OVERDUE_PREFIX) };
}

afterEach(() => vi.restoreAllMocks());

describe('backup drill under the D1 LIKE limit (RT-1547)', () => {
  it('the drill prefix is longer than D1 allows in a LIKE pattern', () => {
    expect(Buffer.byteLength(`${TITLE_PREFIX} %`)).toBeGreaterThan(LIKE_MAX_BYTES);
  });

  it('files the drill and, past the deadline, the overdue alert without a LIKE over 50 bytes', async () => {
    vi.spyOn(console, 'info').mockImplementation(() => undefined);
    const { env, drills, alerts } = await setup();
    const { filed } = await runBackupDrillWeekly(env, MON_0230);
    expect(filed).toEqual(expect.any(Number));
    const created = Date.parse(drills()[0]!.created_at);
    const late = await runBackupDrillWeekly(env, created + DEADLINE_MS + 60_000);
    expect(late.overdue).toEqual(expect.any(Number));
    expect(drills()).toHaveLength(1);
    expect(alerts()).toMatchObject([{ priority: 'urgent' }]);
  });

  it('logs a failed step with its cause, still files the drill, and fails the job', async () => {
    vi.spyOn(console, 'info').mockImplementation(() => undefined);
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { env, drills } = await setup(/substr\(title/);
    await expect(runBackupDrillWeekly(env, MON_0230)).rejects.toThrow(/backup drill failed: watch_last: .*injected failure/);
    const logged = errors.mock.calls.map(([line]) => JSON.parse(String(line)) as Record<string, string>);
    expect(logged).toContainEqual(expect.objectContaining({ event: 'backup_drill_failed', step: 'watch_last', cause: 'SQLITE_ERROR: injected' }));
    expect(drills()).toHaveLength(1);
  });
});
