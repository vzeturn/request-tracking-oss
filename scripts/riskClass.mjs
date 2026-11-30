// Release risk classifier (RT-1530). Pure: classifyChange takes the changed paths, changesSince reads them from git.
// Light only when EVERY path (and the old path of a rename) is on the allowlist. Standard (owner 29/11: a small change
// must not wait 25 minutes): a small code change (at most STANDARD_MAX_LINES lines over STANDARD_MAX_FILES files) that
// touches no risky hint; it runs every test and gets the short canary windows, which fall back to the risky window when
// the early stop does not prove enough. Anything else, including a change whose size is unknown, is risky.
import { spawnSync } from 'node:child_process';

const LIGHT = [/^docs\//, /\.md$/i, /^CHANGELOG/i, /^test\//, /^eval\/golden-pass\.json$/, /^eval\/golden\//];

const RISKY_HINTS = [
  [/^migrations\//, 'migration'],
  [/^src\/auth/, 'auth'],
  [/(money|billing|payment|invoice)/i, 'money path'],
  [/(dispatch|modelRouter|router)/i, 'routing/dispatch'],
  [/^scripts\/(deploy|canary|bluegreen)/, 'deploy tooling'],
  [/^wrangler\./, 'wrangler config'],
  [/^(package\.json|pnpm-lock\.yaml)$/, 'dependencies'],
];

const isLight = (path) => LIGHT.some((re) => re.test(path));
const hintOf = (path) => RISKY_HINTS.find(([re]) => re.test(path))?.[1];

export const STANDARD_MAX_LINES = 400;
export const STANDARD_MAX_FILES = 12;

function reasonFor(path) {
  for (const [re, why] of RISKY_HINTS) if (re.test(path)) return `${path}: ${why}`;
  return `${path}: not on the light allowlist`;
}

/**
 * changes: [{status, path, oldPath?}], lines: lines added + deleted (null = unknown)
 * -> { risk: 'light' | 'standard' | 'risky', reasons }
 */
export function classifyChange(changes, lines = null) {
  const reasons = [];
  let hinted = false;
  for (const change of changes) {
    for (const path of [change.path, change.oldPath].filter(Boolean)) {
      if (isLight(path)) continue;
      reasons.push(reasonFor(path));
      if (hintOf(path)) hinted = true;
    }
  }
  const unique = [...new Set(reasons)];
  if (unique.length === 0) return { risk: 'light', reasons: unique };
  const code = changes.filter((c) => !isLight(c.path) || (c.oldPath && !isLight(c.oldPath))).length;
  const small = Number.isFinite(lines) && lines <= STANDARD_MAX_LINES && code <= STANDARD_MAX_FILES;
  if (!hinted && small) return { risk: 'standard', reasons: [`small code change: ${code} file(s), ${lines} line(s)`, ...unique] };
  if (!hinted) unique.push(`too big for standard: ${code} file(s), ${lines ?? 'unknown'} line(s) (max ${STANDARD_MAX_FILES}/${STANDARD_MAX_LINES})`);
  return { risk: 'risky', reasons: unique };
}

/** Lines added + deleted between base and HEAD (git diff --numstat; a binary file counts as STANDARD_MAX_LINES). */
export function linesSince(base, cwd = process.cwd()) {
  const res = spawnSync('git', ['diff', '--numstat', '-M', base, 'HEAD'], { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (res.status !== 0) throw new Error(`git diff --numstat ${base} HEAD exited ${res.status}`);
  return res.stdout.split('\n').filter(Boolean).reduce((sum, line) => {
    const [added, deleted] = line.split('\t');
    return sum + (added === '-' ? STANDARD_MAX_LINES : Number(added) + Number(deleted));
  }, 0);
}

/** Parses `git diff --name-status -M` output. */
export function parseNameStatus(text) {
  return text.split('\n').filter(Boolean).map((line) => {
    const [status, first, second] = line.split('\t');
    return status.startsWith('R') || status.startsWith('C') ? { status, path: second, oldPath: first } : { status, path: first };
  });
}

/** Changed paths between base and HEAD; throws when git cannot say (the caller then treats the change as risky). */
export function changesSince(base, cwd = process.cwd()) {
  const res = spawnSync('git', ['diff', '--name-status', '-M', base, 'HEAD'], { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (res.status !== 0) throw new Error(`git diff ${base} HEAD exited ${res.status}: ${String(res.stderr).trim().slice(-200)}`);
  return parseNameStatus(res.stdout);
}
