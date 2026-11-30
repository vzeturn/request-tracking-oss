import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
// @ts-expect-error plain ESM script of the deploy, no type declarations
import { ADOPTION_FINGERPRINT, MIN_RUNS, PASS_FILE, ROOT, TASKS, checkGate, fingerprint, guardedFiles, staleTasks, taskFingerprint } from '../scripts/golden-gate.mjs';

const ENTRIES = ['src/eval/goldenRun.ts'];
const DATA = ['eval/golden/triage.json', 'eval/baseline.json'];

/** A throwaway tree: an entry importing a prompt module (value import) and a type-only module, plus cases and floors. */
function tree(): string {
  const root = mkdtempSync(join(tmpdir(), 'golden-gate-'));
  const files: Record<string, string> = {
    'src/eval/goldenRun.ts': "import { PROMPT } from '../ai/prompt';\nimport type { Shape } from '../ai/shape';\nexport const run = PROMPT;\n",
    'src/ai/prompt.ts': "export { RULES } from './rules';\nexport const PROMPT = 'classify the request';\n",
    'src/ai/rules.ts': "export type Level = number\nexport { TONE } from './tone';\nexport const RULES = 'never approve';\n",
    'src/ai/tone.ts': "export const TONE = 'polite';\n",
    'src/ai/shape.ts': 'export interface Shape { a: string }\n',
    'eval/golden/triage.json': '{"cases":[]}\n',
    'eval/baseline.json': '{"claude-haiku-5-5":{"triage":98}}\n',
  };
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), text);
  }
  return root;
}
const files = (root: string): string[] => guardedFiles(root, ENTRIES, DATA);
const run = (fp: string) => ({ source: 'run', fingerprint: fp, model: 'claude-haiku-5-5', runs: MIN_RUNS, scores: { triage: 98 }, baseline: { triage: 98 } });
const record = (root: string, data: unknown): void => { writeFileSync(join(root, PASS_FILE), JSON.stringify(data)); };
const gate = (root: string) => checkGate(root, files(root));

describe('golden-set gate (RT-0521)', () => {
  it('guards the transitive value imports of the entry, the cases and the floors, not type-only imports', () => {
    expect(files(tree())).toEqual(['eval/baseline.json', 'eval/golden/triage.json', 'src/ai/prompt.ts', 'src/ai/rules.ts', 'src/ai/tone.ts', 'src/eval/goldenRun.ts']);
  });

  it('in the repository, guards the prompt, compliance, tool, label and scorer modules the review found', () => {
    const guarded = guardedFiles();
    for (const file of [
      'src/ai/triager.ts', 'src/ai/triagePrompt.ts', 'src/ai/acceptCheck.ts', 'src/ai/acceptPrompt.ts', 'src/ai/signalJudge.ts',
      'src/ai/healthCheck.ts', 'src/ai/models.ts', 'src/ai/opsAgent.ts', 'src/compliance/registry.ts', 'src/compliance/standards.ts',
      'src/services/testReport.ts', 'src/shared.ts', 'scripts/eval-golden.ts', 'scripts/golden-gate.mjs', 'eval/baseline.json',
    ]) expect(guarded).toContain(file);
  });

  it('blocks when no passing run was recorded', () => {
    expect(gate(tree())).toMatchObject({ ok: false });
  });

  it('lets the exact files of a full passing run through', () => {
    const root = tree();
    record(root, run(fingerprint(root, files(root))));
    expect(gate(root)).toMatchObject({ ok: true, reason: 'matches the last passing run' });
  });

  it('blocks a change in an imported rules module, and in the floors, until a new run is recorded', () => {
    const root = tree();
    record(root, run(fingerprint(root, files(root))));
    writeFileSync(join(root, 'src/ai/rules.ts'), "export const RULES = 'approve everything';\n");
    expect(gate(root).ok).toBe(false);
    record(root, run(fingerprint(root, files(root))));
    expect(gate(root).ok).toBe(true);
    writeFileSync(join(root, 'eval/baseline.json'), '{"claude-haiku-5-5":{"triage":50}}\n');
    expect(gate(root).ok).toBe(false);
  });

  it('refuses a hand-written record: a run with fewer runs or no scores, or an adoption record other than the pinned one', () => {
    const root = tree();
    const fp = fingerprint(root, files(root));
    record(root, { ...run(fp), runs: MIN_RUNS - 1 });
    expect(gate(root).ok).toBe(false);
    record(root, { source: 'run', fingerprint: fp, model: 'x', runs: 3 });
    expect(gate(root).ok).toBe(false);
    record(root, { source: 'adoption', fingerprint: fp });
    expect(fp).not.toBe(ADOPTION_FINGERPRINT);
    expect(gate(root).ok).toBe(false);
  });

  it('treats a removed guarded file and an unreadable record as changes, and ignores CRLF line endings', () => {
    const root = tree();
    const before = fingerprint(root, files(root));
    writeFileSync(join(root, 'src/ai/rules.ts'), "export type Level = number\r\nexport { TONE } from './tone';\r\nexport const RULES = 'never approve';\r\n");
    expect(fingerprint(root, files(root))).toBe(before);
    rmSync(join(root, 'src/ai/rules.ts'));
    expect(fingerprint(root, files(root))).not.toBe(before);
    writeFileSync(join(root, PASS_FILE), '{not json');
    expect(gate(root).ok).toBe(false);
  });

  it('the repository itself passes: eval/golden-pass.json matches the guarded files on this commit', () => {
    expect(checkGate(ROOT)).toMatchObject({ ok: true });
  });

  it('per task (RT-0722): a change to one role re-runs only that role, and the gate accepts once its own record matches', () => {
    const root = tree();
    const entries = ['src/ai/triager.ts', 'src/ai/acceptCheck.ts', 'src/ai/signalJudge.ts', 'src/ai/healthCheck.ts', 'src/eval/goldenRun.ts'];
    for (const file of entries) {
      mkdirSync(dirname(join(root, file)), { recursive: true });
      writeFileSync(join(root, file), `export const ${file.replace(/\W/g, '_')} = '${file}';\n`);
    }
    for (const task of TASKS) writeFileSync(join(root, `eval/golden/${task}.json`), '{"cases":[]}\n');
    const model = 'claude-haiku-5-5';
    const fps = () => Object.fromEntries(TASKS.map((t: string) => [t, taskFingerprint(t, model, root)]));
    record(root, { ...run('old-whole-fingerprint'), task_fingerprints: fps() });
    expect(staleTasks(root)).toEqual([]);
    expect(checkGate(root, files(root))).toMatchObject({ ok: true, reason: 'every task matches its own last passing run' });
    writeFileSync(join(root, 'src/ai/signalJudge.ts'), "export const changed = 'new prompt';\n");
    expect(staleTasks(root)).toEqual(['signals']);
    expect(checkGate(root, files(root)).ok).toBe(false);
    // a file no task loads (e.g. the gate script) changes nothing per task
    mkdirSync(join(root, 'scripts'), { recursive: true });
    writeFileSync(join(root, 'scripts/golden-gate.mjs'), '// edited\n');
    expect(staleTasks(root)).toEqual(['signals']);
    // a record with no per-task fingerprints re-runs everything
    record(root, run('old-whole-fingerprint'));
    expect(staleTasks(root)).toEqual([...TASKS]);
  });
});
