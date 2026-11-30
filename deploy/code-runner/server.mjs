// RT-1523 (ADR 0163): the hub's code workspace. One small Fly machine that the RT Worker drives over HTTPS with a
// bearer: it unpacks a repository archive the Worker streams in (the runner never holds a GitHub token), lists and
// reads files, applies exact edits, runs the check command the hub chose as an unprivileged user with a clean
// environment and a timeout, and returns the changed files. Pushing and the pull request stay in the Worker (gitRelay).
// The machine exits by itself when idle; Fly starts it again on the next call, so it costs nothing between jobs.
import http from 'node:http';
import { spawn } from 'node:child_process';
import { chown, lstat, mkdir, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  JOB_ID, LIMITS, MOUNT_ROOT, SWEEP, applyEdit, archiveLimit, authorized, isShipJob, jobEnv, mainPathspec, maxJobs, mountName, mountedPaths, openRefusal,
  parseStatus, reapable, redact, safeRel, shouldIdleExit, tail,
} from './lib.mjs';
import { shipRoute, shipping } from './ship.mjs';

const TOKEN = process.env.RUNNER_TOKEN ?? '';
const ROOT = process.env.WORK_ROOT ?? '/work';
const PORT = Number(process.env.PORT ?? 8080);
const JOB_UID = Number(process.env.JOB_UID ?? 1000);
const JOB_GID = Number(process.env.JOB_GID ?? 1000);
const ARCHIVE_BYTES = archiveLimit(process.env.ARCHIVE_MAX_MB);
const IDLE_EXIT_MS = Number(process.env.IDLE_EXIT_MINUTES ?? 10) * 60_000 || LIMITS.idleExitMs;
const MAX_JOBS = maxJobs(process.env.MAX_JOBS);
const KEEP_MS = Number(process.env.KEEP_MINUTES ?? 30) * 60_000 || LIMITS.keepMs;
// RT-1541: author of the local baseline commits; the deployment sets it (deploy.sh), the repo names no address.
const GIT_EMAIL = process.env.RUNNER_GIT_EMAIL || 'noreply@localhost';
const VERSION = '1.4.0';

/** id -> { dir, src, home, created, touched, busy, mounts: Map(name -> abs dir) } (RT-1626 mounts) */
const jobs = new Map();
let lastCall = Date.now();

const log = (event, fields = {}) => {
  process.stdout.write(`${redact(JSON.stringify({ at: new Date().toISOString(), event, ...fields }))}\n`);
};

class HttpError extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}

/** Runs a command, as the job user unless told otherwise; output is capped (its end kept) and redacted. */
function exec(cmd, args, { cwd, env, timeoutMs = 60_000, stdin = null, asJob = true, outputBytes = LIMITS.outputBytes } = {}) {
  return new Promise((resolve) => {
    const started = Date.now();
    const child = spawn(cmd, args, {
      cwd, env: env ?? jobEnv('/tmp'), detached: true,
      stdio: [stdin ? 'pipe' : 'ignore', 'pipe', 'pipe'],
      ...(asJob ? { uid: JOB_UID, gid: JOB_GID } : {}),
    });
    let out = '';
    const take = (chunk) => { out = (out + chunk.toString('utf8')).slice(-outputBytes * 2); };
    child.stdout.on('data', take);
    child.stderr.on('data', take);
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try { process.kill(-child.pid, 'SIGKILL'); } catch (error) { log('kill_failed', { error: String(error) }); }
    }, timeoutMs);
    child.on('error', (error) => { take(Buffer.from(`\n[spawn error] ${error.message}`)); });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ exit: timedOut ? null : code, timed_out: timedOut, ms: Date.now() - started, output: redact(tail(out, outputBytes)) });
    });
    if (stdin) stdin(child.stdin);
  });
}

const git = (job, args, timeoutMs = 60_000, cwd = job.src, outputBytes = LIMITS.outputBytes) => exec('git', args, { cwd, env: jobEnv(job.home), timeoutMs, outputBytes });
/** A file listing, read whole: the default output cap keeps only the end, which hid most of a larger repo from the hub. */
const lsFiles = (job, args, cwd = job.src) => git(job, ['ls-files', '-z', ...args], 60_000, cwd, LIMITS.treeBytes);

async function readJson(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > LIMITS.jsonBytes) throw new HttpError(413, 'TOO_LARGE', 'JSON body over the limit.');
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch { throw new HttpError(400, 'BAD_JSON', 'Body is not JSON.'); }
}

function send(res, status, body) {
  const text = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(text);
}

/**
 * The absolute path of a repo file, refusing symlinks anywhere on the way (an archive may carry one to /etc). `root`:
 * the checkout the path is relative to (the main one, or a mounted repo's for its changes, RT-1626).
 */
async function inside(job, rel, { mustExist }, root = job.src) {
  const clean = safeRel(rel);
  if (!clean) throw new HttpError(400, 'BAD_PATH', `bad path: ${String(rel).slice(0, 100)}`);
  const abs = path.join(root, clean);
  // The nearest existing ancestor must resolve inside the checkout: a new file under a symlinked dir would escape.
  let ancestor = path.dirname(abs);
  while (ancestor.length > root.length && !(await lstat(ancestor).catch(() => null))) ancestor = path.dirname(ancestor);
  const real = await realpath(ancestor).catch(() => null);
  if (real === null || (real !== root && !real.startsWith(`${root}/`))) throw new HttpError(400, 'BAD_PATH', `${clean}: outside the checkout`);
  const info = await lstat(abs).catch(() => null);
  if (info && !info.isFile()) throw new HttpError(400, 'BAD_PATH', `${clean}: not a regular file`);
  if (!info && mustExist) return { clean, abs, info: null };
  return { clean, abs, info };
}

function jobOf(id) {
  const job = jobs.get(id);
  if (!job) throw new HttpError(404, 'NO_JOB', 'No such job (closed, expired, or the machine restarted).');
  return job;
}

async function openJob(id, req) {
  if (jobs.has(id)) throw new HttpError(409, 'EXISTS', 'Job already open.');
  // RT-1621 review: a ship runs alone (lib.mjs openRefusal). Checked and set before any await, so two opens never race.
  const refused = openRefusal(id, jobs.keys(), { shipping: shipping(), max: MAX_JOBS });
  if (refused) throw new HttpError(...refused);
  const dir = path.join(ROOT, id);
  const job = { dir, src: path.join(dir, 'src'), home: path.join(dir, 'home'), created: Date.now(), touched: Date.now(), mounts: new Map() };
  jobs.set(id, job);
  try {
    if (isShipJob(id)) {
      // Nothing an earlier job left running may watch or touch the ship's tree while it unpacks.
      const swept = await exec('sh', ['-c', SWEEP, 'sweep'], { cwd: ROOT, env: jobEnv('/tmp'), timeoutMs: 30_000 });
      if (swept.exit !== 0) throw new HttpError(500, 'SWEEP', `sweep failed: ${swept.output.slice(-300)}`);
    }
    await mkdir(job.src, { recursive: true });
    await mkdir(job.home, { recursive: true });
    for (const p of [dir, job.src, job.home]) await chown(p, JOB_UID, JOB_GID);
    const size = await unpack(job, job.src, req);
    await baseline(job, job.src);
    const files = await lsFiles(job, []);
    const count = files.output.split('\0').filter(Boolean).length;
    log('job_open', { job: id, bytes: size, files: count });
    return { id, files: count, bytes: size };
  } catch (error) {
    jobs.delete(id);
    await rm(dir, { recursive: true, force: true });
    throw error;
  }
}

/** Streams the gzipped tarball of `req` into `dest` as the job user; returns its size. */
async function unpack(job, dest, req) {
  let size = 0;
  let tooLarge = false;
  const untar = await exec('tar', ['-xzf', '-', '--strip-components=1', '--no-same-owner', '--no-same-permissions', '-C', dest], {
    cwd: dest, env: jobEnv(job.home), timeoutMs: 120_000,
    stdin: (sink) => {
      req.on('data', (chunk) => {
        size += chunk.length;
        // Past the limit the rest is read and dropped, so the caller gets the 413 instead of a cut connection.
        if (tooLarge) return;
        if (size > ARCHIVE_BYTES) { tooLarge = true; sink.destroy(); return; }
        if (!sink.write(chunk)) { req.pause(); sink.once('drain', () => req.resume()); }
      });
      req.on('end', () => sink.end());
      req.on('error', () => sink.destroy());
      sink.on('error', () => undefined);
    },
  });
  if (tooLarge) throw new HttpError(413, 'TOO_LARGE', `Archive over the limit of ${Math.round(ARCHIVE_BYTES / 1024 / 1024)} MB (ARCHIVE_MAX_MB).`);
  if (untar.exit !== 0) throw new HttpError(400, 'BAD_ARCHIVE', `tar failed: ${untar.output.slice(-500)}`);
  return size;
}

/** A baseline commit so the changes are exactly what git reports against it. */
async function baseline(job, cwd) {
  for (const args of [
    ['init', '-q', '-b', 'base'], ['config', 'user.email', GIT_EMAIL], ['config', 'user.name', 'RT hub'],
    ['config', 'core.hooksPath', '/dev/null'], ['add', '-A'], ['commit', '-q', '--no-verify', '--allow-empty', '-m', 'base'],
  ]) {
    const step = await git(job, args, 120_000, cwd);
    if (step.exit !== 0) throw new HttpError(500, 'GIT', `git ${args[0]} failed: ${step.output.slice(-500)}`);
  }
}

/**
 * RT-1626: unpacks a secondary repo's archive at MOUNT_ROOT/<name> of an open job, with its own baseline commit. The
 * main checkout must not have that path itself; a failed mount leaves nothing behind.
 */
async function mountRepo(job, rawName, req) {
  const name = mountName(rawName);
  if (!name) throw new HttpError(400, 'BAD_NAME', 'mount name: a-z, 0-9, . _ -, at most 40.');
  if (job.mounts.has(name)) throw new HttpError(409, 'EXISTS', `${name} already mounted.`);
  const parent = path.join(job.src, MOUNT_ROOT);
  const dir = path.join(parent, name);
  const parentInfo = await lstat(parent).catch(() => null);
  if (parentInfo && !parentInfo.isDirectory()) throw new HttpError(409, 'MOUNT_TAKEN', `${MOUNT_ROOT} is a file of the main repo.`);
  if (await lstat(dir).catch(() => null)) throw new HttpError(409, 'MOUNT_TAKEN', `${MOUNT_ROOT}/${name} exists in the main repo.`);
  if (!parentInfo) { await mkdir(parent); await chown(parent, JOB_UID, JOB_GID); }
  await mkdir(dir);
  await chown(dir, JOB_UID, JOB_GID);
  try {
    const size = await unpack(job, dir, req);
    await baseline(job, dir);
    const files = await lsFiles(job, [], dir);
    const count = files.output.split('\0').filter(Boolean).length;
    job.mounts.set(name, dir);
    log('job_mount', { job: path.basename(job.dir), repo: name, bytes: size, files: count });
    return { name, files: count, bytes: size };
  } catch (error) {
    await rm(dir, { recursive: true, force: true });
    throw error;
  }
}

async function tree(job) {
  const out = await lsFiles(job, ['--cached', '--others', '--exclude-standard', ...mainPathspec(job.mounts.size)]);
  const paths = out.output.split('\0').filter(Boolean);
  for (const [name, dir] of job.mounts) {
    const sub = await lsFiles(job, ['--cached', '--others', '--exclude-standard'], dir);
    paths.push(...mountedPaths(name, sub.output.split('\0').filter(Boolean)));
  }
  return { paths: paths.slice(0, LIMITS.treePaths) };
}

async function readFiles(job, body) {
  const paths = Array.isArray(body.paths) ? body.paths.slice(0, 50) : [];
  let total = 0;
  const files = [];
  for (const rel of paths) {
    let found;
    try { found = await inside(job, rel, { mustExist: true }); } catch (error) {
      if (!(error instanceof HttpError)) throw error;
      files.push({ path: String(rel).slice(0, 200), content: null, error: error.message });
      continue;
    }
    const { clean, abs, info } = found;
    if (!info) { files.push({ path: clean, content: null, error: 'missing' }); continue; }
    if (info.size > LIMITS.readFileBytes || total + info.size > LIMITS.readTotalBytes) { files.push({ path: clean, content: null, error: 'too large' }); continue; }
    total += info.size;
    files.push({ path: clean, content: await readFile(abs, 'utf8') });
  }
  return { files };
}

async function editFiles(job, body) {
  const edits = Array.isArray(body.edits) ? body.edits.slice(0, 50) : [];
  const applied = [];
  const errors = [];
  for (const edit of edits) {
    try {
      const { clean, abs, info } = await inside(job, edit?.path, { mustExist: false });
      const before = info ? await readFile(abs, 'utf8') : null;
      const result = applyEdit(before, edit);
      if (!result.ok) { errors.push({ path: clean, error: result.error }); continue; }
      if (!info) {
        const made = await mkdir(path.dirname(abs), { recursive: true });
        if (made) await exec('chown', ['-R', `${JOB_UID}:${JOB_GID}`, made], { asJob: false });
      }
      await writeFile(abs, result.text, 'utf8');
      if (!info) await chown(abs, JOB_UID, JOB_GID);
      applied.push(clean);
    } catch (error) {
      errors.push({ path: String(edit?.path ?? '').slice(0, 200), error: error instanceof HttpError ? error.message : 'edit failed' });
      if (!(error instanceof HttpError)) log('edit_failed', { error: String(error) });
    }
  }
  return { applied, errors };
}

async function runCommand(job, body) {
  const cmd = typeof body.cmd === 'string' ? body.cmd : '';
  if (!cmd || cmd.length > 2000) throw new HttpError(400, 'BAD_CMD', 'cmd: 1..2000 chars.');
  const timeoutS = Math.min(Math.max(Number(body.timeout_s) || 120, 5), LIMITS.runTimeoutS);
  const result = await exec('sh', ['-c', cmd], { cwd: job.src, env: jobEnv(job.home, body.env ?? {}), timeoutMs: timeoutS * 1000 });
  log('job_run', { job: path.basename(job.dir), exit: result.exit, timed_out: result.timed_out, ms: result.ms });
  return result;
}

/** The changes of the main checkout, or of the mounted repo `repo` (RT-1626), with paths relative to that repo. */
async function changes(job, repo) {
  const root = repo ? job.mounts.get(repo) : job.src;
  if (!root) throw new HttpError(404, 'NO_MOUNT', `${String(repo).slice(0, 40)} is not mounted.`);
  const spec = repo ? [] : mainPathspec(job.mounts.size);
  const status = await git(job, ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--no-renames', ...spec], 60_000, root);
  if (status.exit !== 0) throw new HttpError(500, 'GIT', 'git status failed.');
  const listed = parseStatus(status.output).slice(0, LIMITS.changeFiles);
  const files = [];
  for (const entry of listed) {
    if (entry.deleted) { files.push({ path: entry.path, deleted: true }); continue; }
    const { clean, abs, info } = await inside(job, entry.path, { mustExist: true }, root);
    if (!info) { files.push({ path: clean, deleted: true }); continue; }
    files.push({ path: clean, content_b64: (await readFile(abs)).toString('base64'), mode: info.mode & 0o111 ? '100755' : '100644' });
  }
  await git(job, ['add', '-A', ...spec], 60_000, root);
  const diff = await git(job, ['diff', '--cached', '--no-color', '--no-ext-diff', '--no-renames'], 60_000, root);
  return { files, diff: diff.output.slice(0, LIMITS.diffBytes), truncated: diff.output.length > LIMITS.diffBytes };
}

async function closeJob(id) {
  const job = jobs.get(id);
  jobs.delete(id);
  if (job) await rm(job.dir, { recursive: true, force: true });
  log('job_closed', { job: id, found: Boolean(job) });
  return { closed: Boolean(job) };
}

async function route(req, res) {
  const url = new URL(req.url ?? '/', 'http://runner');
  if (req.method === 'GET' && url.pathname === '/health') return send(res, 200, { ok: true, version: VERSION, jobs: jobs.size, max_jobs: MAX_JOBS, shipping: shipping() || [...jobs.keys()].some(isShipJob) });
  if (!authorized(req.headers.authorization, TOKEN)) {
    log('unauthorized', { path: url.pathname });
    return send(res, 401, { error: 'UNAUTHORIZED' });
  }
  lastCall = Date.now();
  const otherJobs = (id) => [...jobs.keys()].filter((key) => key !== id).length;
  if (await shipRoute(req, res, url, { exec, jobOf, closeJob, readJson, send, log, HttpError, otherJobs })) return; // RT-1621: ship.mjs
  const match = /^\/jobs\/([^/]+)(?:\/(tree|read|edit|run|changes|repos\/([^/]+)))?$/.exec(url.pathname);
  if (!match || !JOB_ID.test(match[1])) return send(res, 404, { error: 'NOT_FOUND' });
  const [, id, rawOp, mount] = match;
  const op = mount === undefined ? rawOp : 'repos';
  const key = `${req.method} ${op ?? ''}`;
  if (key === 'POST ') return send(res, 201, await openJob(id, req));
  if (key === 'DELETE ') return send(res, 200, await closeJob(id));
  const job = jobOf(id);
  job.touched = Date.now();
  if (job.busy) throw new HttpError(409, 'BUSY_JOB', 'Another call of this job is running.');
  job.busy = true;
  try {
    if (key === 'GET tree') return send(res, 200, await tree(job));
    if (key === 'POST read') return send(res, 200, await readFiles(job, await readJson(req)));
    if (key === 'POST edit') return send(res, 200, await editFiles(job, await readJson(req)));
    if (key === 'POST run') return send(res, 200, await runCommand(job, await readJson(req)));
    if (key === 'GET changes') return send(res, 200, await changes(job, url.searchParams.get('repo') || ''));
    if (key === 'POST repos') return send(res, 201, await mountRepo(job, decodeURIComponent(mount), req));
    return send(res, 405, { error: 'METHOD' });
  } finally {
    job.busy = false;
    job.touched = Date.now();
    lastCall = Date.now();
  }
}

const server = http.createServer((req, res) => {
  route(req, res).catch((error) => {
    const status = error instanceof HttpError ? error.status : 500;
    if (!(error instanceof HttpError)) log('error', { path: req.url, error: String(error).slice(0, 500) });
    if (!res.headersSent) send(res, status, { error: error instanceof HttpError ? error.code : 'INTERNAL', message: error instanceof HttpError ? error.message : 'internal error' });
    else res.end();
  });
});
server.requestTimeout = (LIMITS.runTimeoutS + 60) * 1000;

/**
 * RT-1621: a job the hub paused between cron ticks stays while it is touched within KEEP_MS (lib.mjs reapable); an
 * untouched or too old job goes. The runner exits only with no open job, so a paused job's checkout survives.
 */
setInterval(async () => {
  const now = Date.now();
  for (const [id, job] of jobs) {
    if (reapable(job, now, { keepMs: KEEP_MS })) {
      log('job_reaped', { job: id, idle_s: Math.round((now - job.touched) / 1000), age_s: Math.round((now - job.created) / 1000) });
      await closeJob(id).catch((error) => log('reap_failed', { job: id, error: String(error) }));
    }
  }
  if (shouldIdleExit(jobs.size, lastCall, now, IDLE_EXIT_MS)) {
    log('idle_exit', { idle_s: Math.round((now - lastCall) / 1000) });
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 5_000).unref();
  }
}, 30_000).unref();

process.on('SIGTERM', () => { log('sigterm'); server.close(() => process.exit(0)); setTimeout(() => process.exit(0), 5_000).unref(); });

// Nothing survives a restart: a job dir left from a previous run is removed before the first call.
await mkdir(ROOT, { recursive: true });
for (const name of await readdir(ROOT)) await rm(path.join(ROOT, name), { recursive: true, force: true });
if (TOKEN.length < 32) log('no_token', { note: 'RUNNER_TOKEN unset or short: every job call is refused' });
server.listen(PORT, () => log('listening', { port: PORT, version: VERSION }));
