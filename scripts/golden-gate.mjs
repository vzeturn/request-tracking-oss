#!/usr/bin/env node
// Golden-set gate (RT-0521, docs/AI_GOLDEN_SET.md). A change to the prompt, rules, answer schema or model routing of the
// four AI roles the golden set measures may not ship until `pnpm eval:golden` has passed on exactly those files.
//   node scripts/golden-gate.mjs           # exit 0 when the guarded files match the last passing run, 1 otherwise
//   node scripts/golden-gate.mjs --print   # print the current fingerprint and the guarded files
// `pnpm eval:golden` (full run, no --task) writes eval/golden-pass.json only when no task dropped below eval/baseline.json;
// commit that file with the change. scripts/deploy.mjs runs this gate before it deploys.
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = join(fileURLToPath(new URL('.', import.meta.url)), '..');
export const PASS_FILE = 'eval/golden-pass.json';

/**
 * What decides the four measured answers is every module the golden run loads, not a hand-kept list (RT-0521 review):
 * the entry points below and everything they import (value imports, relative paths), plus the cases and the floors.
 */
export const ENTRIES = ['src/eval/goldenRun.ts', 'src/ai/triager.ts', 'scripts/eval-golden.ts', 'scripts/golden-gate.mjs'];
export const DATA = ['eval/golden/triage.json', 'eval/golden/accept.json', 'eval/golden/signals.json', 'eval/golden/health.json', 'eval/baseline.json'];
/** The one fingerprint a non-run record may carry: the prompts in production when the gate was adopted (2026-11-21). */
export const ADOPTION_FINGERPRINT = 'a24fe1c0bef608a65703a8ae68a38f642bf4a70c932daddb43e0e0ac17f33a5d';
/**
 * A pass needs the mean of this many runs. LEAN (RT-0722, 2026-11-22): while RT is being upgraded heavily the cost of the
 * gate is cut to one run per task (accept included). The floors still apply, so a real drop still blocks; a single run is
 * noisier (accept can swing several cases), so a borderline fail is re-run, not waved through. When the project is stable
 * raise this to 3 (the baseline was recorded as a mean of three): every lean record then stops being valid and the next
 * `pnpm eval:golden --all` re-measures at the full standard. The record keeps the runs it was made with, to see which are lean.
 */
export const MIN_RUNS = 1;

// A clause may span lines but never runs into the next import/export statement (a type alias without `;` must not
// swallow the import after it).
const IMPORT = /(?:^|\n)\s*(import|export)\s+(type\s+)?(?:(?:(?!\n\s*(?:import|export)\b)[^'";])*?\sfrom\s+)?['"](\.{1,2}\/[^'"]+)['"]/g;

function resolveImport(root, from, spec) {
  const base = join(dirname(from), spec);
  for (const candidate of [base, base.replace(/\.js$/, '.ts'), `${base}.ts`, `${base}.mjs`, join(base, 'index.ts')]) {
    const path = join(root, candidate);
    if (existsSync(path) && statSync(path).isFile()) return candidate.split(sep).join('/');
  }
  return null;
}

/** The entry points and their transitive value imports, sorted. A missing entry is listed so it counts as a change. */
export function guardedFiles(root = ROOT, entries = ENTRIES, data = DATA) {
  const seen = new Set();
  const stack = [...entries];
  while (stack.length) {
    const file = stack.pop();
    if (seen.has(file)) continue;
    seen.add(file);
    const path = join(root, file);
    if (!existsSync(path)) continue;
    for (const match of readFileSync(path, 'utf8').matchAll(IMPORT)) {
      if (match[2]) continue; // `import type` is erased: it cannot change a prompt
      const next = resolveImport(root, file, match[3]);
      if (next) stack.push(next);
    }
  }
  return [...seen, ...data].sort();
}

/** The gate's own constant is left out of its hash, or recording the adoption point would change what it pins. */
const contentOf = (file, text) => (file === 'scripts/golden-gate.mjs' ? text.replace(/^export const ADOPTION_FINGERPRINT = .*$/m, '') : text);

/** sha256 over each guarded file's path and content, in a fixed order; a missing file counts as its own value. */
export function fingerprint(root = ROOT, files = guardedFiles(root)) {
  const hash = createHash('sha256');
  for (const file of [...files].sort()) {
    const path = join(root, file);
    hash.update(`${file}\0`);
    // Line endings do not change what the model reads.
    hash.update(existsSync(path) ? contentOf(file, readFileSync(path, 'utf8').replace(/\r\n/g, '\n')) : '\0missing\0');
    hash.update('\0');
  }
  return hash.digest('hex');
}

/**
 * RT-0722: the whole-set fingerprint above re-runs all four tasks for any change, e.g. a transport tweak that only one role
 * loads, or the gate script itself. Each task also has its own fingerprint (its entry module and everything it imports,
 * its cases, its floor, and the shared scorer `src/eval/goldenRun.ts`); a pass is valid when every task's own fingerprint
 * matches the one recorded for it, so `pnpm eval:golden` re-runs only the tasks whose inputs changed.
 */
export const TASK_ENTRIES = {
  triage: ['src/ai/triager.ts'], accept: ['src/ai/acceptCheck.ts'], signals: ['src/ai/signalJudge.ts'], health: ['src/ai/healthCheck.ts'],
};
export const TASKS = Object.keys(TASK_ENTRIES);
const SHARED = ['src/eval/goldenRun.ts'];

export function taskFingerprint(task, model, root = ROOT) {
  const files = guardedFiles(root, [...TASK_ENTRIES[task], ...SHARED], [`eval/golden/${task}.json`]);
  const hash = createHash('sha256').update(fingerprint(root, files));
  let floor = null;
  try { floor = JSON.parse(readFileSync(join(root, 'eval/baseline.json'), 'utf8'))?.[model]?.[task] ?? null; } catch { /* no floors yet: counts as null */ }
  return hash.update(`\0floor:${floor}`).digest('hex');
}

/** Tasks whose own inputs changed since the recorded pass (all of them when there is no per-task record). */
export function staleTasks(root = ROOT) {
  const pass = readPass(root);
  const recorded = pass?.task_fingerprints;
  const model = pass?.model ?? 'claude-haiku-5-5';
  return TASKS.filter((task) => !recorded || recorded[task] !== taskFingerprint(task, model, root));
}

/** The recorded pass, or null when there is none or it cannot be read. */
export function readPass(root = ROOT) {
  const path = join(root, PASS_FILE);
  if (!existsSync(path)) return null;
  try {
    const data = JSON.parse(readFileSync(path, 'utf8'));
    return data && typeof data.fingerprint === 'string' ? data : null;
  } catch (error) {
    console.error(JSON.stringify({ event: 'golden_pass_unreadable', error: String(error) }));
    return null;
  }
}

/** A record the gate accepts: a full passing run, or the pinned adoption point. */
function validRecord(pass) {
  if (pass.source === 'run') {
    return Number(pass.runs) >= MIN_RUNS && typeof pass.model === 'string' && pass.scores && typeof pass.scores === 'object' && pass.baseline && typeof pass.baseline === 'object';
  }
  return pass.source === 'adoption' && pass.fingerprint === ADOPTION_FINGERPRINT;
}

/** { ok, current, recorded, reason }: ok only when the last passing run was made on exactly the current files. */
export function checkGate(root = ROOT, files = guardedFiles(root)) {
  const current = fingerprint(root, files);
  const pass = readPass(root);
  if (!pass) return { ok: false, current, recorded: null, reason: `no ${PASS_FILE}: run pnpm eval:golden and commit the file it writes` };
  if (!validRecord(pass)) {
    return { ok: false, current, recorded: pass.fingerprint, reason: `${PASS_FILE} is not a full passing run (source run, >= ${MIN_RUNS} runs, scores and floors) nor the pinned adoption point` };
  }
  const perTask = pass.source === 'run' && pass.task_fingerprints && staleTasks(root).length === 0;
  if (pass.fingerprint !== current && !perTask) {
    return {
      ok: false, current, recorded: pass.fingerprint,
      reason: 'a module the golden-set roles load (prompts, rules, routing, scorer, gate), the cases or the floors changed since the last passing run: ' +
        `run pnpm eval:golden (it must not drop below eval/baseline.json) and commit ${PASS_FILE}`,
    };
  }
  return { ok: true, current, recorded: pass.fingerprint, reason: pass.source === 'run' ? (perTask && pass.fingerprint !== current ? 'every task matches its own last passing run' : 'matches the last passing run') : 'matches the adoption point' };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  if (process.argv.includes('--print')) {
    console.info(JSON.stringify({ fingerprint: fingerprint(), files: guardedFiles() }, null, 2));
  } else if (process.argv.includes('--stale')) {
    console.info(JSON.stringify({ stale: staleTasks() }));
  } else {
    const result = checkGate();
    console.info(JSON.stringify({ event: result.ok ? 'golden_gate_ok' : 'golden_gate_blocked', ...result }));
    process.exitCode = result.ok ? 0 : 1;
  }
}
