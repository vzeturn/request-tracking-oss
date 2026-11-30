// RT-1621 (ADR 0168): the ship endpoint of the hub code runner. The hub opens a job (the merge's archive), starts the
// project's own repo gate here, and polls until it ends. The project's deploy token(s) come in the start call only:
// they live in the child's environment, never on disk, are masked from the output, and the job dir is wiped at the end.
// RT-1621 review: a ship runs alone (no other job open; server.mjs opens none while it runs), every other process of
// the job user is killed before and after the gate, and the gate gets a fresh cache, tmp and HOME under its own job dir
// (never the /cache the code jobs share), wiped with the job.
import { LIMITS, SWEEP, isShipJob, jobEnv, redact } from './lib.mjs';

/** A ship runs longer than a test run: the repo gates canary and soak. */
export const SHIP_LIMITS = Object.freeze({ timeoutS: 3600, defaultS: 1800, secrets: 8, secretBytes: 8 * 1024, resultTtlMs: 60 * 60_000 });

const SECRET_NAME = /^[A-Z][A-Z0-9_]{1,60}$/;
/** Names a secret may not take: they would change how the command runs rather than what it deploys. */
const RESERVED = /^(PATH|HOME|LANG|CI|TERM|NO_COLOR|SHELL|ENV|BASH_ENV|IFS|TMPDIR|NODE_OPTIONS|NODE_PATH|LD_.*|DYLD_.*|GIT_.*|MISE_.*|COREPACK_.*|GOMODCACHE|GOCACHE|GOFLAGS|NUGET_PACKAGES|HUB_SHIP_.*|SOURCE_VERSION)$/;

/**
 * The child's environment: the job's plain one plus the validated secrets; throws on a bad name or value. With a
 * cache dir (the route passes the job's own), every package cache and TMPDIR live there instead of the shared /cache.
 */
export function shipEnv(home, plain = {}, secrets = {}, { cache } = {}) {
  const entries = Object.entries(secrets ?? {});
  if (entries.length > SHIP_LIMITS.secrets) throw new Error(`at most ${SHIP_LIMITS.secrets} secrets`);
  for (const [name, value] of entries) {
    if (!SECRET_NAME.test(name) || RESERVED.test(name)) throw new Error(`secret name not allowed: ${name.slice(0, 64)}`);
    if (typeof value !== 'string' || value.length === 0 || value.length > SHIP_LIMITS.secretBytes) throw new Error(`secret ${name}: 1..${SHIP_LIMITS.secretBytes} chars`);
  }
  const base = cache ? { ...jobEnv(home, plain, { cache }), TMPDIR: `${cache}/tmp` } : jobEnv(home, plain);
  return { ...base, ...Object.fromEntries(entries) };
}

/**
 * Output safe to return: every secret value cut out, then the generic credential shapes. A tail that starts mid-line
 * drops that partial first line, so half of a value that was cut at the boundary is never shown either.
 */
export function maskOutput(text, values) {
  let out = String(text ?? '');
  const cut = /^…\[\d+ chars cut\]\n/.exec(out);
  if (cut) {
    const rest = out.slice(cut[0].length);
    const nl = rest.indexOf('\n');
    out = cut[0] + (nl >= 0 ? rest.slice(nl + 1) : '');
  }
  for (const value of values) if (typeof value === 'string' && value.length >= 4) out = out.split(value).join('[redacted]');
  return redact(out);
}

const ROUTE = /^\/jobs\/([a-z0-9-]{6,64})\/ship$/;
/** job id -> { state: 'running' } | { state: 'done', exit, timed_out, ms, output, at } */
const ships = new Map();
/** Ship jobs whose gate (or its sweeps) still runs, even if their job was closed meanwhile: server.mjs opens nothing then. */
const active = new Set();

/** True while a gate runs (server.mjs openJob and /health). */
export const shipping = () => active.size > 0;

const prune = (now) => {
  for (const [id, s] of ships) if (s.state === 'done' && now - s.at > SHIP_LIMITS.resultTtlMs) ships.delete(id);
};

/**
 * POST /jobs/:id/ship {cmd, timeout_s, env, secrets} starts the gate in the job dir and answers 202 at once;
 * GET /jobs/:id/ship answers {state: 'running'} or the result. False for any other path (server.mjs routes it).
 * deps: { exec, jobOf, closeJob, readJson, send, log, HttpError, otherJobs(id) -> count of other open jobs } of server.mjs.
 */
export async function shipRoute(req, res, url, deps) {
  const match = ROUTE.exec(url.pathname);
  if (!match) return false;
  const id = match[1];
  prune(Date.now());
  if (req.method === 'GET') {
    const s = ships.get(id);
    if (!s) throw new deps.HttpError(404, 'NO_SHIP', 'No ship for this job (never started, expired, or the machine restarted).');
    deps.send(res, 200, s);
    return true;
  }
  if (req.method !== 'POST') throw new deps.HttpError(405, 'METHOD', 'GET or POST.');
  if (!isShipJob(id)) throw new deps.HttpError(400, 'NOT_SHIP_JOB', 'Only a ship-… job can ship.');
  const job = deps.jobOf(id);
  const refuse = () => {
    if (job.busy || ships.get(id)?.state === 'running') throw new deps.HttpError(409, 'BUSY_JOB', 'Another call of this job is running.');
    if (deps.otherJobs(id) > 0) throw new deps.HttpError(409, 'RUNNER_BUSY', 'Other jobs are open: a ship runs alone on the runner.');
  };
  refuse();
  const body = await deps.readJson(req);
  refuse();
  const cmd = typeof body.cmd === 'string' ? body.cmd : '';
  if (!cmd || cmd.length > 2000) throw new deps.HttpError(400, 'BAD_CMD', 'cmd: 1..2000 chars.');
  const timeoutS = Math.min(Math.max(Number(body.timeout_s) || SHIP_LIMITS.defaultS, 60), SHIP_LIMITS.timeoutS);
  let env;
  const cache = `${job.dir}/cache`;
  try { env = shipEnv(job.home, body.env ?? {}, body.secrets ?? {}, { cache }); } catch (error) { throw new deps.HttpError(400, 'BAD_SECRETS', error.message); }
  const values = Object.values(body.secrets ?? {});
  // The reaper skips a busy job, so a long gate keeps its dir until it ends.
  job.busy = true;
  active.add(id);
  ships.set(id, { state: 'running', started: Date.now() });
  deps.log('ship_started', { job: id, timeout_s: timeoutS, secrets: Object.keys(body.secrets ?? {}).length });
  const sweep = (dir) => deps.exec('sh', ['-c', SWEEP, 'sweep', ...(dir ? [dir] : [])], { cwd: job.dir, env: jobEnv(job.home), timeoutMs: 30_000 });
  void (async () => {
    const swept = await sweep(cache);
    if (swept.exit !== 0) throw new Error(`sweep before the gate failed (exit ${swept.exit}): ${String(swept.output).slice(-200)}`);
    return deps.exec('sh', ['-c', cmd], { cwd: job.src, env, timeoutMs: timeoutS * 1000 });
  })()
    .then((result) => {
      ships.set(id, { state: 'done', exit: result.exit, timed_out: result.timed_out, ms: result.ms, output: maskOutput(result.output, values).slice(-LIMITS.outputBytes), at: Date.now() });
      deps.log('ship_done', { job: id, exit: result.exit, timed_out: result.timed_out, ms: result.ms });
    })
    .catch((error) => {
      ships.set(id, { state: 'done', exit: null, timed_out: false, ms: 0, output: maskOutput(`[ship error] ${String(error)}`, values), at: Date.now() });
      deps.log('ship_failed', { job: id, error: maskOutput(String(error), values).slice(0, 300) });
    })
    .finally(async () => {
      // What the gate left running (it holds the secrets in its environment) goes before anything else may open.
      const after = await sweep('').catch((error) => ({ exit: null, output: String(error) }));
      if (after.exit !== 0) deps.log('ship_sweep_failed', { job: id, exit: after.exit, error: maskOutput(String(after.output), values).slice(-300) });
      job.busy = false;
      await deps.closeJob(id).catch((error) => deps.log('ship_close_failed', { job: id, error: String(error).slice(0, 300) }));
      active.delete(id);
    });
  deps.send(res, 202, { state: 'running' });
  return true;
}

/** Test hook: forget every ship result and running gate. */
export const resetShips = () => { ships.clear(); active.clear(); };
