import { AppError, type Env } from '../env';

/**
 * Client of the hub's code runner (RT-1523, ADR 0163): Fly app rt-code-runner (deploy/code-runner). It holds one
 * ephemeral checkout per job, unpacked from the archive the hub streams in, and never a GitHub token: the hub reads
 * the repo and writes the branch through gitRelay itself. Bearer CODE_RUNNER_TOKEN; never logged or returned.
 */

export interface RunnerFile { path: string; content_b64?: string; deleted?: boolean; mode?: string }
export interface RunnerRead { path: string; content: string | null; error?: string }
export interface RunnerEdit { path: string; old: string; new: string }
export interface RunResult { exit: number | null; timed_out: boolean; ms: number; output: string }
export interface RunnerChanges { files: RunnerFile[]; diff: string; truncated: boolean }

export interface CodeRunner {
  open(job: string, archive: ReadableStream<Uint8Array> | ArrayBuffer): Promise<{ files: number }>;
  tree(job: string): Promise<string[]>;
  read(job: string, paths: string[]): Promise<RunnerRead[]>;
  edit(job: string, edits: RunnerEdit[]): Promise<{ applied: string[]; errors: Array<{ path: string; error: string }> }>;
  run(job: string, cmd: string, timeoutS: number): Promise<RunResult>;
  /** RT-1626: `repo` = a mounted secondary repo's name: its changes, paths relative to that repo; none = the main checkout. */
  changes(job: string, repo?: string): Promise<RunnerChanges>;
  /** RT-1626: unpacks a secondary repo's archive at hub-repos/<name> of an open job (runner 1.4.0+). */
  mount?(job: string, name: string, archive: ReadableStream<Uint8Array> | ArrayBuffer): Promise<{ files: number }>;
  close(job: string): Promise<void>;
  /** RT-1621: jobs the runner takes at once and holds now (GET /health); absent on an older runner or a fake. */
  capacity?(): Promise<{ max: number; busy: number }>;
}

/** A cold start (machine stopped) takes a few seconds; a job call longer than this is a stuck runner. */
const CALL_MS = 180_000;

export const runnerConfigured = (env: Env): boolean => Boolean(env.CODE_RUNNER_URL && (env.CODE_RUNNER_TOKEN?.length ?? 0) >= 32);

/** The runner over HTTPS, or null when its URL or token is not set (the 'code' class then never starts). */
export function httpRunner(env: Env): CodeRunner | null {
  if (!runnerConfigured(env)) return null;
  const base = String(env.CODE_RUNNER_URL).replace(/\/+$/, '');
  const token = String(env.CODE_RUNNER_TOKEN);
  const call = async <T>(method: string, path: string, body?: BodyInit, type = 'application/json'): Promise<T> => {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, ...(body === undefined ? {} : { 'content-type': type }) },
      body,
      signal: AbortSignal.timeout(CALL_MS),
    });
    const text = await res.text();
    if (!res.ok) {
      let code = 'RUNNER';
      let message = text.slice(0, 300);
      try { ({ error: code = 'RUNNER', message = '' } = JSON.parse(text) as { error?: string; message?: string }); } catch { /* not JSON: kept as text */ }
      throw new AppError(res.status === 429 ? 429 : 502, 'CODE_RUNNER', `runner ${method} ${path.split('/').slice(0, 2).join('/')}: ${res.status} ${code} ${String(message).slice(0, 300)}`);
    }
    return (text ? JSON.parse(text) : {}) as T;
  };
  const json = (value: unknown): string => JSON.stringify(value);
  return {
    open: (job, archive) => call<{ files: number }>('POST', `/jobs/${job}`, archive as BodyInit, 'application/gzip'),
    tree: async (job) => (await call<{ paths: string[] }>('GET', `/jobs/${job}/tree`)).paths ?? [],
    read: async (job, paths) => (await call<{ files: RunnerRead[] }>('POST', `/jobs/${job}/read`, json({ paths }))).files ?? [],
    edit: (job, edits) => call('POST', `/jobs/${job}/edit`, json({ edits })),
    run: (job, cmd, timeoutS) => call<RunResult>('POST', `/jobs/${job}/run`, json({ cmd, timeout_s: timeoutS })),
    changes: (job, repo) => call<RunnerChanges>('GET', `/jobs/${job}/changes${repo ? `?repo=${encodeURIComponent(repo)}` : ''}`),
    mount: (job, name, archive) => call<{ files: number }>('POST', `/jobs/${job}/repos/${encodeURIComponent(name)}`, archive as BodyInit, 'application/gzip'),
    close: async (job) => { await call('DELETE', `/jobs/${job}`); },
    capacity: async () => {
      const health = await call<{ jobs?: number; max_jobs?: number }>('GET', '/health');
      return { max: Number(health.max_jobs) || 2, busy: Number(health.jobs) || 0 };
    },
  };
}
