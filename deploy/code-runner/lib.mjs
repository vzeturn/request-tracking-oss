// RT-1523 (ADR 0163): pure helpers of the hub code runner (server.mjs), kept apart so vitest can test them.
import { timingSafeEqual } from 'node:crypto';

/** A job id is the Worker's own: lowercase, digits and dashes only, so it is safe as a directory name. */
export const JOB_ID = /^[a-z0-9-]{6,64}$/;

export const LIMITS = Object.freeze({
  /** Jobs at once by default (RT-1621: env MAX_JOBS, see maxJobs); one more gets 429 and the hub tries a later run. */
  jobs: 4,
  /**
   * RT-1621: a job the hub left open between two cron ticks (a paused full job) is kept while the hub touched it within
   * keepMs (env KEEP_MINUTES); none is kept past maxAgeMs, even when the Worker never closed it.
   */
  keepMs: 30 * 60_000,
  maxAgeMs: 6 * 60 * 60_000,
  /** No authorised call and no job for this long: the process exits and Fly leaves the machine stopped. */
  idleExitMs: 10 * 60_000,
  archiveBytes: 100 * 1024 * 1024,
  jsonBytes: 4 * 1024 * 1024,
  readFileBytes: 200 * 1024,
  readTotalBytes: 800 * 1024,
  treePaths: 20_000,
  /** RT-1621: a file listing is read whole (20 000 paths fit); the 64 KB cap of command output cut it to its end. */
  treeBytes: 8 * 1024 * 1024,
  runTimeoutS: 600,
  outputBytes: 64 * 1024,
  changeFiles: 400,
  diffBytes: 60 * 1024,
});

/** RT-1621: the reaper's rule. A busy job is never reaped; an open job goes when untouched for keepMs or older than maxAgeMs. */
export function reapable(job, now, { keepMs = LIMITS.keepMs, maxAgeMs = LIMITS.maxAgeMs } = {}) {
  if (job.busy) return false;
  return now - (job.touched ?? job.created) > keepMs || now - job.created > maxAgeMs;
}

/** RT-1621: the runner exits only with no open job (a paused job's checkout must survive) and no call for idleMs. */
export const shouldIdleExit = (openJobs, lastCall, now, idleMs = LIMITS.idleExitMs) => openJobs === 0 && now - lastCall > idleMs;

/** RT-1621: jobs at once from env MAX_JOBS (fly.toml [env]), 1..8; anything else is the default. */
export function maxJobs(raw) {
  const n = Number(raw);
  return Number.isInteger(n) && n >= 1 ? Math.min(n, 8) : LIMITS.jobs;
}

/** RT-1621: archive size limit in bytes from env ARCHIVE_MAX_MB (fly.toml [env]), 10..1024 MB; anything else is the default. */
export function archiveLimit(raw) {
  const mb = Number(raw);
  return Number.isInteger(mb) && mb >= 10 ? Math.min(mb, 1024) * 1024 * 1024 : LIMITS.archiveBytes;
}

/** Bearer check in constant time; an empty configured token refuses everyone. */
export function authorized(header, token) {
  if (typeof token !== 'string' || token.length < 32) return false;
  const given = typeof header === 'string' && header.startsWith('Bearer ') ? header.slice(7) : '';
  const a = Buffer.from(given);
  const b = Buffer.from(token);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** A repo-relative path, normalised; null for anything absolute, empty, escaping (..) or inside .git. */
export function safeRel(rel) {
  if (typeof rel !== 'string' || rel.length === 0 || rel.length > 400 || rel.includes('\0') || rel.includes('\\')) return null;
  if (rel.startsWith('/')) return null;
  const parts = rel.split('/');
  if (parts.some((p) => p === '' || p === '.' || p === '..' || p === '.git')) return null;
  return parts.join('/');
}

/**
 * One exact search/replace: `old` must occur exactly once in `text`. `old` = '' creates a file that does not exist yet
 * (text === null). Returns the new text or the reason it cannot apply.
 */
export function applyEdit(text, edit) {
  const old = typeof edit?.old === 'string' ? edit.old : null;
  const next = typeof edit?.new === 'string' ? edit.new : null;
  if (old === null || next === null) return { ok: false, error: 'old and new must be strings' };
  if (text === null) return old === '' ? { ok: true, text: next } : { ok: false, error: 'file does not exist' };
  if (old === '') return { ok: false, error: 'file exists: old must quote the text to replace' };
  const first = text.indexOf(old);
  if (first < 0) return { ok: false, error: 'old text not found' };
  if (text.indexOf(old, first + 1) >= 0) return { ok: false, error: 'old text found more than once: quote more context' };
  return { ok: true, text: text.slice(0, first) + next + text.slice(first + old.length) };
}

const SECRET_PATTERNS = [
  /\b(?:ghp|gho|ghs|ghu|ghr)_[A-Za-z0-9]{20,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
  /\bsk-ant-[A-Za-z0-9_-]{10,}/g,
  /\b(Bearer|token)[ =:]+[A-Za-z0-9._~+/-]{16,}=*/gi,
  /(https?:\/\/)[^\s/@:]+:[^\s/@]+@/g,
  /([?&](?:token|access_token|sig|signature|X-Amz-Signature)=)[^&\s"']+/gi,
];

/** Output that may carry a credential (a clone URL, a header echoed by a tool) with the credential cut out. */
export function redact(text) {
  let out = String(text ?? '');
  out = out.replace(SECRET_PATTERNS[0], '[redacted]').replace(SECRET_PATTERNS[1], '[redacted]').replace(SECRET_PATTERNS[2], '[redacted]');
  out = out.replace(SECRET_PATTERNS[5], (_m, key) => `${key}[redacted]`);
  out = out.replace(SECRET_PATTERNS[4], (_m, scheme) => `${scheme}[redacted]@`);
  out = out.replace(SECRET_PATTERNS[3], (_m, word) => `${word} [redacted]`);
  return out;
}

/** The last `max` characters, marked when cut: test output ends with what failed. */
export function tail(text, max) {
  const s = String(text ?? '');
  return s.length <= max ? s : `…[${s.length - max} chars cut]\n${s.slice(s.length - max)}`;
}

/**
 * `git status --porcelain=v1 -z --untracked-files=all --no-renames` as [{path, deleted}]. Every change is listed by
 * its final path; a rename shows as a delete plus an add because renames are off.
 */
export function parseStatus(z) {
  const out = [];
  for (const entry of String(z ?? '').split('\0')) {
    if (entry.length < 4) continue;
    const code = entry.slice(0, 2);
    const path = entry.slice(3);
    out.push({ path, deleted: code.includes('D') });
  }
  return out;
}

/**
 * RT-1621: toolchains baked into the image by mise (Dockerfile; root-owned, read-only for the job user since the RT-1621
 * review) and the package caches shared by the code jobs of one boot. A ship never uses CACHE_DIR (ship.mjs).
 */
export const TOOLS_DIR = '/opt/mise';
export const CACHE_DIR = '/cache';

/**
 * The environment a job command sees: no runner token, no Fly variables, only what a build needs. RT-1621: the image's
 * toolchains (go, dotnet, templ via mise; pnpm via corepack) on PATH, and the package caches (pnpm store, npm, Go
 * modules and build cache, NuGet, corepack, mise downloads) under one shared dir, so the second job of a boot installs
 * from cache instead of the network.
 */
export function jobEnv(home, extra = {}, { tools = TOOLS_DIR, cache = CACHE_DIR, work = '/work' } = {}) {
  return {
    PATH: `${home}/.local/share/mise/shims:${tools}/shims:/usr/local/bin:/usr/bin:/bin`,
    HOME: home, LANG: 'C.UTF-8', CI: '1', TERM: 'dumb', NO_COLOR: '1',
    GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_NOSYSTEM: '1',
    MISE_DATA_DIR: tools, MISE_GLOBAL_CONFIG_FILE: `${tools}/config.toml`, MISE_CACHE_DIR: `${cache}/mise`,
    MISE_TRUSTED_CONFIG_PATHS: work, MISE_YES: '1',
    COREPACK_HOME: `${cache}/corepack`, COREPACK_ENABLE_DOWNLOAD_PROMPT: '0',
    npm_config_cache: `${cache}/npm`, npm_config_store_dir: `${cache}/pnpm-store`,
    GOMODCACHE: `${cache}/go/mod`, GOCACHE: `${cache}/go/build`, GOFLAGS: '-modcacherw',
    NUGET_PACKAGES: `${cache}/nuget`, DOTNET_CLI_TELEMETRY_OPTOUT: '1', DOTNET_NOLOGO: '1', DOTNET_SKIP_FIRST_TIME_EXPERIENCE: '1',
    ...Object.fromEntries(Object.entries(extra).filter(([k, v]) => /^[A-Z][A-Z0-9_]{0,40}$/.test(k) && typeof v === 'string' && !/TOKEN|SECRET|KEY|PASS/.test(k))),
  };
}

/**
 * RT-1626: secondary repos of a job (the hub's setting git_relay_extra_repos, src/services/extraRepos.ts) are unpacked
 * at MOUNT_ROOT/<name> inside the main checkout, each with its own baseline commit, so read/edit/run see one workspace
 * and changes are reported per repo. The main checkout's git calls exclude MOUNT_ROOT (mainPathspec).
 */
export const MOUNT_ROOT = 'hub-repos';
const MOUNT_NAME = /^[a-z0-9][a-z0-9._-]{0,39}$/;
/** A safe mount directory name, or null. */
export const mountName = (name) => (typeof name === 'string' && MOUNT_NAME.test(name) ? name : null);
/** Pathspec args for the main checkout's git calls: nothing without mounts, else everything but MOUNT_ROOT. */
export const mainPathspec = (mounts) => (mounts > 0 ? ['--', '.', `:(exclude)${MOUNT_ROOT}`] : []);
/** Paths of a mounted repo as the workspace shows them. */
export const mountedPaths = (name, paths) => paths.map((p) => `${MOUNT_ROOT}/${name}/${p}`);

/** RT-1621 review: the hub names its ship jobs ship-… (src/services/hubShip.ts). A ship runs alone on the runner. */
export const isShipJob = (id) => /^ship-/.test(String(id ?? ''));

/**
 * Why a job may not open now, as [status, code, message], or null. While a ship job is open or its gate runs nothing
 * else opens (a code job of another project could read the gate's environment or tamper with its tools); a ship opens
 * only on an empty runner; otherwise the slot cap.
 */
export function openRefusal(id, openIds, { shipping = false, max }) {
  const open = [...openIds];
  if (shipping || open.some(isShipJob)) return [429, 'SHIPPING', 'A ship runs on the runner; try later.'];
  if (isShipJob(id) && open.length > 0) return [429, 'BUSY', 'Other jobs are open; a ship runs alone.'];
  if (open.length >= max) return [429, 'BUSY', 'Runner busy.'];
  return null;
}

/**
 * Run as the job user (sh -c SWEEP sweep [dir]): kills every other process of that user (what earlier jobs left
 * running could read a gate's environment or touch its tree), then makes dir/tmp when a dir is given.
 */
export const SWEEP = 'kill -s KILL -1 2>/dev/null; [ -z "$1" ] || mkdir -p -- "$1/tmp"';
