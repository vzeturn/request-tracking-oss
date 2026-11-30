// Test-skip record of the deploy (RT-1530): a hash of everything the tests can see, kept with the last passing run.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

export const LAST_PASS = '.provenance/last-pass.json';

const EXCLUDED = (path) => path.startsWith('docs/') || path.endsWith('.md');

/** sha256 over path and content of every tracked file except docs/ and *.md (pnpm-lock.yaml is tracked, so it is in). */
export function treeHash(root = process.cwd()) {
  const res = spawnSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (res.status !== 0) throw new Error(`git ls-files exited ${res.status}`);
  const hash = createHash('sha256');
  for (const path of res.stdout.split('\0').filter(Boolean).sort()) {
    if (EXCLUDED(path)) continue;
    const full = join(root, path);
    hash.update(`${path}\0`);
    hash.update(existsSync(full) ? readFileSync(full) : '\0missing\0');
    hash.update('\0');
  }
  return hash.digest('hex');
}

/** null when the file is missing, corrupt or has no hash: a record that cannot be trusted never skips tests. */
export function readLastPass(file = LAST_PASS) {
  if (!existsSync(file)) return null;
  try {
    const value = JSON.parse(readFileSync(file, 'utf8'));
    return typeof value?.hash === 'string' && typeof value?.at === 'string' ? { hash: value.hash, at: value.at, ...(value.tests ? { tests: value.tests } : {}) } : null;
  } catch {
    return null;
  }
}

export function writeLastPass(hash, file = LAST_PASS, tests = undefined) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify({ hash, at: new Date().toISOString(), ...(tests ? { tests } : {}) }));
}

/** Risky changes never skip; light skips only on an identical hash. */
export const canSkipTests = (risk, hash, last) => risk === 'light' && last != null && last.hash === hash;
