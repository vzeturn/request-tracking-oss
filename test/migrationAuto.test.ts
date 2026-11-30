import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { migrationSafety } from '../scripts/migrationAuto.mjs';

function dir(files: Record<string, string>) {
  const d = mkdtempSync(join(tmpdir(), 'rt-mig-'));
  mkdirSync(d, { recursive: true });
  for (const [n, s] of Object.entries(files)) writeFileSync(join(d, n), s);
  return d;
}

describe('migrationSafety', () => {
  it('accepts an additive migration', () => {
    const d = dir({ '0001_a.sql': 'CREATE TABLE a (id INTEGER);', '0002_b.sql': 'ALTER TABLE a ADD COLUMN x TEXT;' });
    expect(migrationSafety(['0002_b.sql'], d).ok).toBe(true);
  });
  it('rejects duplicate numbers and missing pending files', () => {
    const d = dir({ '0001_a.sql': 'x', '0001_b.sql': 'y' });
    const r = migrationSafety(['0001_b.sql', '0009_gone.sql'], d);
    expect(r.ok).toBe(false);
    expect(r.problems.join(' ')).toContain('duplicate migration number 0001');
    expect(r.problems.join(' ')).toContain('0009_gone.sql');
  });
  it('ignores an old applied duplicate pair when neither file is pending', () => {
    const d = dir({ '0001_a.sql': 'x', '0001_b.sql': 'y', '0002_c.sql': 'z' });
    expect(migrationSafety(['0002_c.sql'], d).ok).toBe(true);
  });
  it('rejects destructive SQL without a backup note, accepts it with one, ignores comments', () => {
    const bad = dir({ '0003_d.sql': 'DROP TABLE old;' });
    expect(migrationSafety(['0003_d.sql'], bad).ok).toBe(false);
    const ok = dir({ '0003_d.sql': '-- backup: verified 2026-11-28\nDROP TABLE old;' });
    expect(migrationSafety(['0003_d.sql'], ok).ok).toBe(true);
    const commented = dir({ '0003_d.sql': '-- DROP TABLE old;\nSELECT 1;' });
    expect(migrationSafety(['0003_d.sql'], commented).ok).toBe(true);
  });
});
