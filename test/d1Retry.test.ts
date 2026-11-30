import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '../src/env';
import { D1_RETRY, isReadOnlySql, resilientD1, withResilientDb, type RetryPolicy } from '../src/d1Retry';
import { runtimeFailure } from '../src/runtimeErrors';
import { fakeD1 } from './d1';

// RT-1210: the weekly backup drill's D1 export blocked rt-db and the hub answered 500 to every request meanwhile.

const exportBusy = (): Error => new Error('D1_ERROR: Currently processing a long-running export.', { cause: new Error('Currently processing a long-running export.') });
const lost = (): Error => new Error('D1_ERROR: Network connection lost.');

/** A D1 stand-in whose next calls fail with the given errors, then answer `value`. */
function flakyDb(failures: Error[], value: unknown = { ok: 1 }) {
  const calls: string[] = [];
  const batches: unknown[][] = [];
  const next = async (op: string): Promise<unknown> => {
    calls.push(op);
    const failure = failures.shift();
    if (failure) throw failure;
    return value;
  };
  const stmt = (sql: string, params: unknown[] = []): unknown => ({
    sql, params,
    bind: (...p: unknown[]) => stmt(sql, p),
    first: (col?: string) => next(`first ${col ?? ''} ${params.join(',')}`.trim()),
    all: () => next('all'),
    run: () => next('run'),
    raw: (options?: unknown) => next(`raw ${JSON.stringify(options ?? null)}`),
  });
  const db = {
    prepare: (sql: string) => stmt(sql),
    batch: async (statements: unknown[]) => { batches.push(statements); return next('batch'); },
    exec: () => next('exec'),
    withSession: () => db,
    dump: async () => new ArrayBuffer(0),
  };
  return { db: db as unknown as D1Database, calls, batches };
}

let waits: number[];
let policy: RetryPolicy;
let warn: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  waits = [];
  policy = { ...D1_RETRY, sleep: async (ms) => { waits.push(ms); }, random: () => 0 };
  warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});
afterEach(() => warn.mockRestore());

describe('runtimeFailure (RT-1210)', () => {
  it('tells an export that holds the database from a lost connection and from real errors', () => {
    expect(runtimeFailure(exportBusy())).toBe('export_busy');
    expect(runtimeFailure(new Error('D1_ERROR', { cause: new Error('Currently processing a long-running export.') }))).toBe('export_busy');
    expect(runtimeFailure(lost())).toBe('connection_lost');
    expect(runtimeFailure(new Error('Durable Object reset because its code was updated.'))).toBe('connection_lost');
    expect(runtimeFailure(new Error('D1_ERROR: storage caused object to be reset'))).toBe('connection_lost');
    expect(runtimeFailure(new Error('D1_ERROR: UNIQUE constraint failed: requests.code: SQLITE_CONSTRAINT'))).toBeNull();
    expect(runtimeFailure('Network connection lost.')).toBe('connection_lost');
    expect(runtimeFailure(undefined)).toBeNull();
  });
});

describe('isReadOnlySql (RT-1210)', () => {
  it('reads only SELECT, WITH and EXPLAIN statements that write nothing', () => {
    expect(isReadOnlySql('SELECT id, updated_at, created_at, deleted_at FROM requests WHERE id = ?')).toBe(true);
    expect(isReadOnlySql('  -- today box\n  WITH open AS (SELECT id FROM requests) SELECT COUNT(*) FROM open')).toBe(true);
    expect(isReadOnlySql('/* plan */ EXPLAIN QUERY PLAN SELECT 1')).toBe(true);
    expect(isReadOnlySql('INSERT INTO events (kind) VALUES (?) RETURNING id')).toBe(false);
    expect(isReadOnlySql("UPDATE settings SET value = ? WHERE key = 'x'")).toBe(false);
    expect(isReadOnlySql('WITH old AS (SELECT id FROM events) DELETE FROM events WHERE id IN old')).toBe(false);
    expect(isReadOnlySql('REPLACE INTO settings (key, value) VALUES (?, ?)')).toBe(false);
    expect(isReadOnlySql('PRAGMA foreign_keys = OFF')).toBe(false);
  });
});

describe('resilientD1 (RT-1210)', () => {
  it('sends a write again while an export holds the database, with growing waits', async () => {
    const { db, calls } = flakyDb([exportBusy(), exportBusy()], { success: true });
    const out = await resilientD1(db, policy).prepare('UPDATE settings SET value = ? WHERE key = ?').bind('a', 'b').run();
    expect(out).toEqual({ success: true });
    expect(calls).toEqual(['run', 'run', 'run']);
    expect(waits).toEqual([250, 500]);
    const logged = warn.mock.calls.map((c) => JSON.parse(String(c[0])) as Record<string, unknown>);
    expect(logged[0]).toMatchObject({ event: 'd1_retry', failure: 'export_busy', op: 'run', attempt: 1, wait_ms: 250 });
  });

  it('never sends a write again after a lost connection: it may already have run', async () => {
    const { db, calls } = flakyDb([lost()]);
    const error = await resilientD1(db, policy).prepare('INSERT INTO events (kind) VALUES (?)').bind('x').run().catch((e: unknown) => e);
    expect((error as Error).message).toBe('D1_ERROR: Network connection lost.');
    expect(calls).toEqual(['run']);
    expect(waits).toEqual([]);
  });

  it('reads again after a lost connection, keeping the bound values and the column', async () => {
    const { db, calls } = flakyDb([lost()], 7);
    expect(await resilientD1(db, policy).prepare('SELECT n FROM t WHERE id = ?').bind(3).first('n')).toBe(7);
    expect(calls).toEqual(['first n 3', 'first n 3']);
    expect(waits).toEqual([250]);
  });

  it('gives up after the policy\'s retries and throws the original error, waits capped', async () => {
    const failures = Array.from({ length: 10 }, exportBusy);
    const { db, calls } = flakyDb(failures);
    const capped: RetryPolicy = { ...policy, retries: 3, maxMs: 600 };
    const error = await resilientD1(db, capped).prepare('SELECT 1').all().catch((e: unknown) => e);
    expect((error as Error).message).toBe('D1_ERROR: Currently processing a long-running export.');
    expect(calls).toHaveLength(4);
    expect(waits).toEqual([250, 500, 600]);
    expect(JSON.parse(String(warn.mock.calls.at(-1)?.[0]))).toMatchObject({ event: 'd1_retry_exhausted', failure: 'export_busy', attempts: 4 });
  });

  it('adds jitter so callers refused together do not come back together', async () => {
    const { db } = flakyDb([exportBusy()]);
    await resilientD1(db, { ...policy, random: () => 1 }).prepare('SELECT 1').first();
    expect(waits).toEqual([375]);
  });

  it('lets every other error through at once', async () => {
    const { db, calls } = flakyDb([new Error('D1_ERROR: no such table: nope: SQLITE_ERROR')]);
    await expect(resilientD1(db, policy).prepare('SELECT * FROM nope').all()).rejects.toThrow('no such table');
    expect(calls).toEqual(['all']);
  });

  it('passes raw() options through', async () => {
    const { db, calls } = flakyDb([]);
    await resilientD1(db, policy).prepare('SELECT 1').raw({ columnNames: true });
    expect(calls).toEqual(['raw {"columnNames":true}']);
  });

  it('hands D1 its own statements in a batch and sends a refused batch again', async () => {
    const { db, calls, batches } = flakyDb([exportBusy()]);
    const inner = db.prepare('UPDATE a SET x = 1');
    const spy = vi.spyOn(db, 'prepare').mockReturnValueOnce(inner);
    const wrapped = resilientD1(db, policy);
    const stmt = wrapped.prepare('UPDATE a SET x = 1');
    expect(stmt).not.toBe(inner);
    await wrapped.batch([stmt, inner]);
    expect(calls).toEqual(['batch', 'batch']);
    expect(batches[0]).toEqual([inner, inner]);
    expect(batches[0]![0]).toBe(inner);
    spy.mockRestore();
  });

  it('never sends a batch with a write again after a lost connection, but re-reads an all-read batch', async () => {
    const writes = flakyDb([lost()]);
    const w = resilientD1(writes.db, policy);
    await expect(w.batch([w.prepare('SELECT 1'), w.prepare('DELETE FROM t')])).rejects.toThrow('Network connection lost');
    expect(writes.calls).toEqual(['batch']);
    const reads = flakyDb([lost()]);
    const r = resilientD1(reads.db, policy);
    await r.batch([r.prepare('SELECT 1'), r.prepare('SELECT 2')]);
    expect(reads.calls).toEqual(['batch', 'batch']);
  });

  it('runs real SQL and batches through the test database', async () => {
    const db = resilientD1(fakeD1() as unknown as D1Database, policy);
    await db.batch([
      db.prepare("INSERT INTO settings (key, value, updated_at) VALUES ('rt1210', 'a', '2026-11-25T00:00:00Z')"),
      db.prepare("UPDATE settings SET value = 'b' WHERE key = 'rt1210'"),
    ]);
    expect(await db.prepare('SELECT value FROM settings WHERE key = ?').bind('rt1210').first('value')).toBe('b');
  });

  it('retries a refused exec and wraps sessions too', async () => {
    const { db, calls } = flakyDb([exportBusy()]);
    const wrapped = resilientD1(db, policy);
    await wrapped.exec('DELETE FROM t');
    expect(calls).toEqual(['exec', 'exec']);
    const session = flakyDb([lost()]);
    await resilientD1(session.db, policy).withSession('first-primary').prepare('SELECT 1').first();
    expect(session.calls).toEqual(['first', 'first']);
  });
});

describe('withResilientDb (RT-1210)', () => {
  it('wraps the binding once and leaves the given env alone', () => {
    const { db } = flakyDb([]);
    const env = { DB: db, PUBLIC_URL: 'https://rt.test' } as unknown as Env;
    const once = withResilientDb(env);
    expect(once.DB).not.toBe(db);
    expect(once.PUBLIC_URL).toBe('https://rt.test');
    expect(env.DB).toBe(db);
    expect(withResilientDb(once)).toBe(once);
  });

  it('keeps an env without a database as it is', () => {
    const env = { PUBLIC_URL: 'https://rt.test' } as unknown as Env;
    expect(withResilientDb(env)).toBe(env);
  });
});
