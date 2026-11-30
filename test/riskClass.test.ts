import { describe, expect, it } from 'vitest';
import { STANDARD_MAX_FILES, STANDARD_MAX_LINES, classifyChange, parseNameStatus } from '../scripts/riskClass.mjs';

const mod = (path: string) => ({ status: 'M', path });
const risk = (...paths: string[]) => classifyChange(paths.map(mod)).risk;
const sized = (lines: number | null, ...paths: string[]) => classifyChange(paths.map(mod), lines).risk;

describe('classifyChange', () => {
  it('is light for docs, markdown, tests and golden records', () => {
    expect(risk('docs/x.md', 'CHANGELOG.md', 'test/a.test.ts', 'eval/golden-pass.json')).toBe('light');
  });
  it('is risky for migrations, auth, dispatch, router, deploy tooling, config and dependencies', () => {
    for (const p of ['migrations/0146_x.sql', 'src/auth.ts', 'src/services/dispatchQueue.ts', 'src/ai/modelRouter.ts', 'scripts/deploy.mjs', 'wrangler.jsonc', 'package.json', 'pnpm-lock.yaml']) {
      expect(risk(p), p).toBe('risky');
    }
  });
  it('treats an unknown path as risky and one risky path among light ones as risky', () => {
    expect(risk('src/unknown/new.ts')).toBe('risky');
    expect(risk('docs/a.md', 'src/unknown/new.ts')).toBe('risky');
  });
  it('classifies a rename by old and new path', () => {
    expect(classifyChange([{ status: 'R100', path: 'src/auth.ts', oldPath: 'docs/a.md' }]).risk).toBe('risky');
    expect(classifyChange([{ status: 'R100', path: 'docs/b.md', oldPath: 'src/auth.ts' }]).risk).toBe('risky');
  });
  it('treats a deleted migration as risky and an empty diff as light', () => {
    expect(classifyChange([{ status: 'D', path: 'migrations/0001.sql' }]).risk).toBe('risky');
    expect(classifyChange([]).risk).toBe('light');
  });
  it('lists the risky paths as reasons', () => {
    expect(classifyChange([mod('src/auth.ts')]).reasons[0]).toContain('src/auth.ts');
  });
});

describe('standard lane (owner 29/11)', () => {
  it('is standard for a small code change with no risky hint', () => {
    expect(sized(40, 'src/services/workflow.ts', 'test/x.test.ts')).toBe('standard');
    expect(sized(STANDARD_MAX_LINES, 'src/unknown/new.ts')).toBe('standard');
  });
  it('stays risky for a risky hint however small, a big change, or an unknown size', () => {
    expect(sized(2, 'src/services/dispatchQueue.ts')).toBe('risky');
    expect(sized(2, 'migrations/0200_x.sql')).toBe('risky');
    expect(sized(STANDARD_MAX_LINES + 1, 'src/services/workflow.ts')).toBe('risky');
    expect(sized(null, 'src/services/workflow.ts')).toBe('risky');
    expect(sized(10, ...Array.from({ length: STANDARD_MAX_FILES + 1 }, (_, i) => `src/f${i}.ts`))).toBe('risky');
  });
  it('keeps light for docs and tests whatever the size', () => {
    expect(sized(5000, 'docs/a.md', 'test/a.test.ts')).toBe('light');
  });
});

describe('parseNameStatus', () => {
  it('reads modify, delete and rename lines', () => {
    expect(parseNameStatus('M\ta.ts\nD\tb.ts\nR090\told.ts\tnew.ts\n')).toEqual([
      { status: 'M', path: 'a.ts' }, { status: 'D', path: 'b.ts' }, { status: 'R090', path: 'new.ts', oldPath: 'old.ts' },
    ]);
  });
});
