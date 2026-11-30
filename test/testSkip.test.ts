import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { canSkipTests, readLastPass, treeHash, writeLastPass } from '../scripts/testSkip.mjs';

function repo() {
  const dir = mkdtempSync(join(tmpdir(), 'rt-skip-'));
  const git = (...a: string[]) => execFileSync('git', a, { cwd: dir, stdio: 'ignore' });
  git('init', '-q');
  mkdirSync(join(dir, 'docs'));
  mkdirSync(join(dir, 'src'));
  writeFileSync(join(dir, 'docs/x.md'), 'a');
  writeFileSync(join(dir, 'src/a.ts'), 'a');
  writeFileSync(join(dir, 'pnpm-lock.yaml'), 'l');
  git('add', '.');
  return dir;
}

describe('treeHash', () => {
  it('ignores docs and markdown but sees code and the lockfile', () => {
    const dir = repo();
    const base = treeHash(dir);
    writeFileSync(join(dir, 'docs/x.md'), 'changed');
    expect(treeHash(dir)).toBe(base);
    writeFileSync(join(dir, 'src/a.ts'), 'changed');
    const code = treeHash(dir);
    expect(code).not.toBe(base);
    writeFileSync(join(dir, 'pnpm-lock.yaml'), 'm');
    expect(treeHash(dir)).not.toBe(code);
  });
});

describe('last pass record', () => {
  it('reads null from a missing or corrupt file and round-trips a written one', () => {
    const dir = mkdtempSync(join(tmpdir(), 'rt-lp-'));
    const file = join(dir, 'last-pass.json');
    expect(readLastPass(file)).toBeNull();
    writeFileSync(file, '{not json');
    expect(readLastPass(file)).toBeNull();
    writeLastPass('abc', file);
    expect(readLastPass(file)?.hash).toBe('abc');
  });
  it('skips only for a light change with an identical hash', () => {
    const last = { hash: 'h', at: 'now' };
    expect(canSkipTests('light', 'h', last)).toBe(true);
    expect(canSkipTests('light', 'x', last)).toBe(false);
    expect(canSkipTests('light', 'h', null)).toBe(false);
    expect(canSkipTests('risky', 'h', last)).toBe(false);
  });
});
