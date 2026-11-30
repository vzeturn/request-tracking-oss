import type { Env } from './env';
import { runtimeFailure, type RuntimeFailure } from './runtimeErrors';

/**
 * Retry with backoff around the D1 binding (RT-1210). The weekly backup drill exports rt-db, and a running export blocks
 * every other request to the database: on 2026-11-25 the hub answered 500 "Currently processing a long-running export"
 * on /api/today, /mcp/cloud and /mcp/dispatch while it ran. Every entry point (fetch, cron, queue, the dispatch Durable
 * Object) wraps `env.DB` once with {@link withResilientDb}, so all call sites get the retry without changing.
 *
 * What is sent again (see runtimeErrors.ts): a statement or batch refused because an export holds the database, always
 * (it never ran); one whose connection was lost, only when every statement in it is a read (a write may have committed).
 * Anything else, and the last failure once the retries are spent, is thrown as it came, after a structured log line.
 */
export interface RetryPolicy {
  /** Attempts after the first one. */
  retries: number;
  /** First wait; each next one doubles up to `maxMs`, plus up to 50 % jitter so callers refused together spread out. */
  baseMs: number;
  maxMs: number;
  sleep: (ms: number) => Promise<void>;
  random: () => number;
}

/** 250 + 500 + 1000 + 2000 + 4000 ms = 7.75 s (up to 11.6 s with jitter): outlasts the ~9 s export of the 34 MB rt-db. */
export const D1_RETRY: RetryPolicy = {
  retries: 5,
  baseMs: 250,
  maxMs: 4000,
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  random: Math.random,
};

const WRITES = /\b(INSERT|UPDATE|DELETE|REPLACE|UPSERT|CREATE|DROP|ALTER|VACUUM|REINDEX|ATTACH|DETACH|PRAGMA|BEGIN|COMMIT|ROLLBACK|SAVEPOINT|RELEASE|ANALYZE)\b/i;

/** A statement that cannot change the database: starts with SELECT, WITH or EXPLAIN and names no writing keyword. */
export function isReadOnlySql(sql: string): boolean {
  const body = sql.replace(/--[^\n]*|\/\*[\s\S]*?\*\//g, ' ');
  return /^\s*(SELECT|WITH|EXPLAIN)\b/i.test(body) && !WRITES.test(body);
}

const mayRetry = (failure: RuntimeFailure | null, readOnly: boolean): boolean =>
  failure === 'export_busy' || (failure === 'connection_lost' && readOnly);

async function retrying<T>(send: () => Promise<T>, readOnly: boolean, op: string, sql: string, policy: RetryPolicy): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await send();
    } catch (error) {
      const failure = runtimeFailure(error);
      const note = { failure, op, sql: sql.slice(0, 80) };
      if (!mayRetry(failure, readOnly)) throw error;
      if (attempt >= policy.retries) {
        console.warn(JSON.stringify({ event: 'd1_retry_exhausted', ...note, attempts: attempt + 1 }));
        throw error;
      }
      const wait = Math.round(Math.min(policy.maxMs, policy.baseMs * 2 ** attempt) * (1 + policy.random() / 2));
      console.warn(JSON.stringify({ event: 'd1_retry', ...note, attempt: attempt + 1, wait_ms: wait }));
      await policy.sleep(wait);
    }
  }
}

/** A prepared statement whose runs retry; `inner` is the binding's own statement, which D1's batch() needs. */
class RetryingStatement {
  constructor(readonly inner: D1PreparedStatement, readonly sql: string, private readonly policy: RetryPolicy) {}

  private send<T>(op: string, run: () => Promise<T>): Promise<T> {
    return retrying(run, isReadOnlySql(this.sql), op, this.sql, this.policy);
  }

  bind(...values: unknown[]): D1PreparedStatement {
    return statement(this.inner.bind(...values), this.sql, this.policy);
  }

  first(column?: string): Promise<unknown> {
    return this.send('first', () => (column === undefined ? this.inner.first() : this.inner.first(column)));
  }

  run(): Promise<D1Result> {
    return this.send('run', () => this.inner.run());
  }

  all(): Promise<D1Result> {
    return this.send('all', () => this.inner.all());
  }

  raw(options?: { columnNames?: boolean }): Promise<unknown> {
    return this.send('raw', () => (options?.columnNames ? this.inner.raw({ columnNames: true }) : this.inner.raw({ columnNames: false })));
  }
}

const statement = (inner: D1PreparedStatement, sql: string, policy: RetryPolicy): D1PreparedStatement =>
  new RetryingStatement(inner, sql, policy) as unknown as D1PreparedStatement;

interface D1Source {
  prepare(sql: string): D1PreparedStatement;
  batch<T>(statements: D1PreparedStatement[]): Promise<D1Result<T>[]>;
}

/** prepare + batch of the binding or of one of its sessions. */
class RetryingSource {
  constructor(protected readonly source: D1Source, protected readonly policy: RetryPolicy) {}

  prepare(sql: string): D1PreparedStatement {
    return statement(this.source.prepare(sql), sql, this.policy);
  }

  batch<T = unknown>(statements: D1PreparedStatement[]): Promise<D1Result<T>[]> {
    const own = statements.map((s) => (s instanceof RetryingStatement ? s.inner : s));
    // A statement prepared outside this wrapper has no known SQL: counted as a write.
    const readOnly = statements.every((s) => s instanceof RetryingStatement && isReadOnlySql(s.sql));
    const sql = statements.map((s) => (s instanceof RetryingStatement ? s.sql : '?')).join('; ');
    return retrying(() => this.source.batch<T>(own), readOnly, 'batch', sql, this.policy);
  }
}

class RetryingSession extends RetryingSource {
  constructor(private readonly session: D1DatabaseSession, policy: RetryPolicy) {
    super(session, policy);
  }

  getBookmark(): D1SessionBookmark | null {
    return this.session.getBookmark();
  }
}

class RetryingD1 extends RetryingSource {
  constructor(private readonly db: D1Database, policy: RetryPolicy) {
    super(db, policy);
  }

  exec(sql: string): Promise<D1ExecResult> {
    return retrying(() => this.db.exec(sql), isReadOnlySql(sql), 'exec', sql, this.policy);
  }

  withSession(constraintOrBookmark?: D1SessionBookmark | D1SessionConstraint): D1DatabaseSession {
    return new RetryingSession(this.db.withSession(constraintOrBookmark), this.policy) as unknown as D1DatabaseSession;
  }

  dump(): Promise<ArrayBuffer> {
    return this.db.dump();
  }
}

/** The binding with retry; a binding already wrapped is returned as it is. */
export function resilientD1(db: D1Database, policy: RetryPolicy = D1_RETRY): D1Database {
  if (db instanceof RetryingD1) return db;
  return new RetryingD1(db, policy) as unknown as D1Database;
}

/** A copy of `env` whose DB retries (RT-1210); the given env is left as it is. */
export function withResilientDb(env: Env, policy: RetryPolicy = D1_RETRY): Env {
  if (!env.DB || env.DB instanceof RetryingD1) return env;
  return { ...env, DB: resilientD1(env.DB, policy) };
}
