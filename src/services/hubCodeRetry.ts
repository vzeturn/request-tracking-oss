import type { CodeRunner } from './codeRunner';

/**
 * RT-1621 (ADR 0165): a call of the hub's code job that failed on the way (network connection lost, a runner machine
 * restarting, 502-504, the model API overloaded) is tried again twice with backoff before the job gives up. Anything
 * else (a refusal, 404 of a closed job, a 4xx) fails at once. Opening a job or mounting a repo is never retried here: its
 * body is a stream; RT-1626 hubCodeRepos.openArchive fetches the archive again and retries the open itself.
 */

// RT-1626: 520-524 are Cloudflare's own answers when the origin (GitHub, the runner) dropped or outlived the request.
const TRANSIENT = /network connection lost|fetch failed|econnreset|econnrefused|socket hang up|connection (reset|closed|refused)|TimeoutError|AbortError|timed out|: (502|503|504|520|522|524)\b|\b(529|overloaded)/i;

export const transient = (error: unknown): boolean =>
  TRANSIENT.test(error instanceof Error ? `${error.name} ${error.message}` : String(error));

/**
 * RT-1624: a job that still failed on a transient error (after the in-job retries above) does not end the approval
 * round: a later cron tick tries the request again as round key `<decided_at>/r<n>`, at most MAX_ROUND_TRIES jobs a round.
 * The SQL reads a job row `j`; its LIKE list mirrors TRANSIENT (D1 has no regex).
 */
export const MAX_ROUND_TRIES = 3;
/** RT-1687 (ADR 0175): the runner restarted (a deploy, a crash) and the job's checkout is gone; the round starts again. */
export const WORKSPACE_LOST = 'workspace lost';
export const workspaceLost = (error: unknown): boolean => /runner \S+ \/jobs: 404 /.test(String(error));
/** The failure text of a full job whose model answered twice without a readable step (hubCodeFull.ts). */
export const UNREADABLE_STEP = 'không trả bước đọc được';
export const TRANSIENT_FAIL_SQL = `(j.state = 'failed' AND (${[
  'network connection lost', 'fetch failed', 'econnreset', 'econnrefused', 'socket hang up', 'connection reset', 'connection closed',
  'connection refused', 'timeouterror', 'aborterror', 'timed out', ': 502 ', ': 503 ', ': 504 ', ': 520', ': 522', ': 524', '529', 'overloaded',
  // RT-1621 (ADR 0173): the model gave no readable step twice in a row; a fault of that call, not of the request.
  UNREADABLE_STEP, WORKSPACE_LOST,
].map((s) => `LOWER(j.reason) LIKE '%${s}%'`).join(' OR ')}))`;
/** Jobs of the request's current approval round, the first attempt and its transient retries (not slice jobs). */
export const ROUND_JOBS_SQL = `j.request_id = r.id AND (j.round_key = COALESCE(r.decided_at, '') OR j.round_key LIKE COALESCE(r.decided_at, '') || '/r%')`;

/**
 * RT-1621 (ADR 0173): a hand-back of the round that the router has answered since with a new reading for a hub lane.
 * The hand-back recorded a routing miss and dropped the reading; a later reading that still names a hub lane means
 * another lane fits, or the lane's capability changed (laneFit.LANE_CAPABILITY), so the old job no longer ends the round.
 * The miss limit (lane_fit.max_misses) and MAX_ROUND_TRIES still bound the tries.
 */
export const REROUTED_HANDOFF_SQL = `(j.state = 'handed_off' AND EXISTS (SELECT 1 FROM model_router_triage mr WHERE mr.request_id = r.id AND mr.state = 'ok'
    AND mr.lane IN ('hub_code', 'hub_code_risky', 'hub_plan') AND mr.created_at > j.created_at))`;

export interface RetryOptions { retries?: number; baseMs?: number; sleep?: (ms: number) => Promise<void> }

export const sleepMs = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Runs `fn`, again after 2 s and 6 s (by default) when it fails with a transient error; the last error is thrown. */
export async function retrying<T>(what: string, fn: () => Promise<T>, opts: RetryOptions = {}): Promise<T> {
  const retries = opts.retries ?? 2;
  const base = opts.baseMs ?? 2_000;
  const sleep = opts.sleep ?? sleepMs;
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await fn();
    } catch (error) {
      if (attempt >= retries || !transient(error)) throw error;
      const wait = base * 3 ** attempt;
      console.warn(JSON.stringify({ event: 'hub_code_retry', what, attempt: attempt + 1, wait_ms: wait, error: String(error).slice(0, 200) }));
      await sleep(wait);
    }
  }
}

/** The same runner with every call but `open` retried on transient errors. */
export function retryingRunner(runner: CodeRunner, opts: RetryOptions = {}): CodeRunner {
  return {
    open: (job, archive) => runner.open(job, archive),
    tree: (job) => retrying('runner.tree', () => runner.tree(job), opts),
    read: (job, paths) => retrying('runner.read', () => runner.read(job, paths), opts),
    edit: (job, edits) => retrying('runner.edit', () => runner.edit(job, edits), opts),
    run: (job, cmd, timeoutS) => retrying('runner.run', () => runner.run(job, cmd, timeoutS), opts),
    changes: (job, repo) => retrying('runner.changes', () => runner.changes(job, repo), opts),
    ...(runner.mount ? { mount: (job: string, name: string, archive: ReadableStream<Uint8Array> | ArrayBuffer) => runner.mount!(job, name, archive) } : {}),
    close: (job) => retrying('runner.close', () => runner.close(job), opts),
    ...(runner.capacity ? { capacity: () => retrying('runner.capacity', () => runner.capacity!(), opts) } : {}),
  };
}
