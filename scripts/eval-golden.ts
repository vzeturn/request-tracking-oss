/**
 * Golden-set runner (RT-0506, docs/AI_GOLDEN_SET.md). Runs the anonymised cases of eval/golden on one model through the
 * hub's real prompt code and prints a score and the cost per task.
 *
 *   pnpm eval:golden                      # every task on claude-haiku-5-5
 *   pnpm eval:golden --task triage --model claude-sonnet-5-5
 *   pnpm eval:golden --write-baseline     # record the scores as the new floor (eval/baseline.json)
 *
 *   pnpm eval:golden --runs 1            # one quick run (default is MIN_RUNS in golden-gate.mjs: 1 while lean, 3 at the full standard)
 *
 * Keys (never printed) follow the hub's key list (RT-0701): slot 1 from ANTHROPIC_API_KEY_EVAL, ANTHROPIC_API_KEY or
 * deploy/secrets/ANTHROPIC_API_KEY; slot 2 from ANTHROPIC_API_KEY_2 or deploy/secrets/ANTHROPIC_API_KEY_2; slot 3 from
 * ANTHROPIC_API_KEY_3 with ANTHROPIC_BASE_URL_3, only when that base URL answers. Calls fail over between them like
 * the hub's, so a spent key 1 does not zero the cases; the run prints which slot served the calls.
 * The run fails (exit 1) when a task scores below its baseline for the same model by more than one case's worth (100 / cases): the model is
 * not deterministic, one case flips between runs, and a real regression moves more than that.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { onKeyServed } from '../src/ai/client';
import { anthropicOpsClient } from '../src/ai/opsAgent';
import { anthropicTriager } from '../src/ai/triager';
import type { Env } from '../src/env';
import { FILE_SCHEMAS, GOLDEN_TASKS, MIN_CASES, type GoldenTask } from '../src/eval/golden';
import { runGoldenTask, summarise, type GoldenFiles, type TaskResult } from '../src/eval/goldenRun';
import { FALLBACK_USD_VND } from '../src/services/cloudCost';
import { MIN_RUNS, PASS_FILE, fingerprint, staleTasks, taskFingerprint } from './golden-gate.mjs';

const ROOT = join(import.meta.dirname, '..');
const DEFAULT_MODEL = 'claude-haiku-5-5';
const BASELINE = join(ROOT, 'eval', 'baseline.json');

type Baseline = Record<string, Partial<Record<GoldenTask, number>>>;

function arg(name: string): string | undefined {
  const at = process.argv.indexOf(`--${name}`);
  return at > 0 ? process.argv[at + 1] : undefined;
}

/** A key from the first set variable, else from its file; undefined when neither is there. */
function readKey(names: readonly string[], file: string): string | undefined {
  for (const name of names) {
    const fromEnv = process.env[name]?.trim();
    if (fromEnv) return fromEnv;
  }
  return existsSync(file) ? readFileSync(file, 'utf8').trim() || undefined : undefined;
}

/** Whether a gateway base URL answers at all (any HTTP status) within five seconds. */
async function reachable(base: string): Promise<boolean> {
  try {
    await fetch(`${base.replace(/\/+$/, '')}/v1/models`, { signal: AbortSignal.timeout(5_000) });
    return true;
  } catch (error) {
    process.stdout.write(`Khoá 3 bỏ qua: ${base} không trả lời (${error instanceof Error ? error.message : String(error)})\n`);
    return false;
  }
}

/**
 * The eval keys as hub env fields (RT-0701). Slot 1, in order: ANTHROPIC_API_KEY_EVAL (a key kept for evaluations,
 * RT-0587), ANTHROPIC_API_KEY, then the file (ANTHROPIC_API_KEY_FILE or deploy/secrets/ANTHROPIC_API_KEY, which a cloud
 * session restores from its kit bundle). Slot 2 and slot 3 are added when present (slot 3 only behind a live gateway).
 */
async function apiKeyEnv(): Promise<Partial<Env>> {
  const secrets = join(ROOT, 'deploy', 'secrets');
  const one = readKey(['ANTHROPIC_API_KEY_EVAL', 'ANTHROPIC_API_KEY'], process.env.ANTHROPIC_API_KEY_FILE ?? join(secrets, 'ANTHROPIC_API_KEY'));
  const two = readKey(['ANTHROPIC_API_KEY_2'], join(secrets, 'ANTHROPIC_API_KEY_2'));
  const three = readKey(['ANTHROPIC_API_KEY_3'], join(secrets, 'ANTHROPIC_API_KEY_3'));
  const base3 = process.env.ANTHROPIC_BASE_URL_3?.trim();
  const env: Partial<Env> = {
    ...(one ? { ANTHROPIC_API_KEY: one } : {}),
    ...(two ? { ANTHROPIC_API_KEY_2: two } : {}),
    ...(three && base3 && await reachable(base3) ? { ANTHROPIC_API_KEY_3: three, ANTHROPIC_BASE_URL_3: base3 } : {}),
  };
  if (Object.keys(env).length === 0) {
    throw new Error('Anthropic key not configured (ANTHROPIC_API_KEY_EVAL, ANTHROPIC_API_KEY, ANTHROPIC_API_KEY_2 or deploy/secrets/)');
  }
  return env;
}

/** An error message safe to print: anything shaped like a key is masked. */
const safeError = (text: string): string => text.replace(/\b(sk-[A-Za-z0-9_-]{6})[A-Za-z0-9_-]+/g, '$1…').replace(/\bksk_[A-Za-z0-9_-]+/g, 'ksk_…');

function loadFiles(): GoldenFiles {
  const read = <T extends GoldenTask>(task: T): unknown => JSON.parse(readFileSync(join(ROOT, 'eval', 'golden', `${task}.json`), 'utf8'));
  const files = {
    triage: FILE_SCHEMAS.triage.parse(read('triage')),
    accept: FILE_SCHEMAS.accept.parse(read('accept')),
    signals: FILE_SCHEMAS.signals.parse(read('signals')),
    health: FILE_SCHEMAS.health.parse(read('health')),
  };
  for (const task of GOLDEN_TASKS) {
    if (files[task].cases.length < MIN_CASES) throw new Error(`${task}: ${files[task].cases.length} cases, need ${MIN_CASES}`);
  }
  return files;
}

const usd = (value: number): string => `$${value.toFixed(4)}`;
const vnd = (value: number): string => `${Math.round(value * FALLBACK_USD_VND).toLocaleString('vi-VN')} đ`;

function report(result: TaskResult, floor: number | undefined): void {
  const extra = result.escalateAgreement !== undefined ? ` · escalate khớp ${result.escalateAgreement}%` : '';
  const vs = floor === undefined ? '' : ` (nền ${floor}${result.score < floor - tolerance(result) ? ', TỤT' : ''})`;
  process.stdout.write(`\n${result.task.padEnd(8)} ${String(result.score).padStart(5)}/100${vs} · ${result.cases.length} ca · ${usd(result.costUsd)} (${vnd(result.costUsd)})${extra}\n`);
  for (const c of result.cases.filter((x) => x.score < 1)) {
    process.stdout.write(`  ${c.id} ${c.score.toFixed(2)} ${c.misses.join('; ')}${c.error ? ` [${safeError(c.error).slice(0, 160)}]` : ''}\n`);
  }
  // RT-0701: the first underlying error in full, so "lỗi gọi model" never hides why a call failed.
  const failed = result.cases.find((c) => c.error);
  if (failed) process.stdout.write(`  Lỗi đầu tiên (${failed.id}): ${safeError(failed.error!).slice(0, 600)}\n`);
}

/** Mean of several runs: case scores averaged per case, costs added. */
function averaged(rounds: TaskResult[]): TaskResult {
  const first = rounds[0]!;
  const cases = first.cases.map((c, i) => {
    const all = rounds.map((r) => r.cases[i]!);
    const escalate = all.map((x) => x.escalateMatch).filter((x): x is boolean => typeof x === 'boolean');
    return {
      id: c.id,
      score: all.reduce((sum, x) => sum + x.score, 0) / all.length,
      misses: [...new Set(all.flatMap((x) => x.misses))],
      costUsd: all.reduce((sum, x) => sum + x.costUsd, 0),
      // Keep the first round's error of the case (RT-0701): averaging used to drop it.
      ...(all.find((x) => x.error)?.error ? { error: all.find((x) => x.error)!.error } : {}),
      escalateMatch: c.escalateMatch === undefined ? undefined : escalate.length ? escalate.every(Boolean) : null,
    };
  });
  return summarise(first.task, first.model, cases);
}

/**
 * RT-0588: the AI acceptance check swings by up to five cases between runs on Haiku (a judgement call per criterion), so
 * a mean of three sits within noise of its floor. A gate-worthy run (>= MIN_RUNS) averages it over more runs; the spread
 * of a single run (about 7 points) then shrinks to about 3 points on the mean, under one case (4.8 of 21 cases).
 */
const TASK_MIN_RUNS: Partial<Record<GoldenTask, number>> = { accept: 6 };
// The extra accept runs belong to the full standard (MIN_RUNS >= 3); in lean mode (MIN_RUNS 1) every task runs once.
const runsFor = (task: GoldenTask, runs: number): number => (MIN_RUNS >= 3 && runs >= MIN_RUNS ? Math.max(runs, TASK_MIN_RUNS[task] ?? runs) : runs);

/** One case's worth of score: the noise of a single run. */
const caseNoise = (result: TaskResult): number => (result.cases.length ? 100 / result.cases.length : 0);
/**
 * RT-0722 lean mode (MIN_RUNS < 3): one run is noisier than the mean of three the floors were recorded with, so a task may sit
 * this many points under its floor before the run fails. The floors in eval/baseline.json stay untouched (editing them would
 * invalidate every task fingerprint and cost a full re-run, and they are the standard to return to). Accept is the noisy one.
 */
const LEAN_SLACK: Record<GoldenTask, number> = { triage: 10, accept: 20, signals: 10, health: 10 };
const tolerance = (result: TaskResult): number => Math.max(caseNoise(result), MIN_RUNS < 3 ? LEAN_SLACK[result.task] : 0);

async function main(): Promise<void> {
  const model = arg('model') ?? DEFAULT_MODEL;
  const only = arg('task');
  if (only && !GOLDEN_TASKS.includes(only as GoldenTask)) throw new Error(`unknown task ${only}; one of ${GOLDEN_TASKS.join(', ')}`);
  // RT-0722: a full run re-measures only the tasks whose own inputs changed (the rest keep their recorded pass); --all forces every task.
  const stale = new Set<string>(staleTasks());
  const tasks = only ? [only as GoldenTask] : process.argv.includes('--all') ? [...GOLDEN_TASKS] : GOLDEN_TASKS.filter((t) => stale.has(t));
  if (!tasks.length) { process.stdout.write('Không có việc nào đổi đầu vào kể từ lượt đạt gần nhất: không cần chạy (pnpm eval:golden --all để ép chạy lại).\n'); return; }
  const files = loadFiles();
  const env = {
    ...(await apiKeyEnv()), TRIAGE_MODEL: model, ACCEPT_CHEAP_MODEL: model, HEALTH_MODEL: model,
  } as unknown as Env;
  const served = new Map<number, number>();
  onKeyServed((slot) => served.set(slot, (served.get(slot) ?? 0) + 1));
  const allGateway = process.env.GOLDEN_GATEWAY_ALL !== '0';
  const triager = anthropicTriager(env, model, allGateway);
  const client = anthropicOpsClient(env);
  const gatewayClient = anthropicOpsClient(env, { timeoutMs: 300_000, maxRetries: 1, lane: 'background', gateway: true });
  if (!triager || !client) throw new Error('model client unavailable');
  const baseline: Baseline = existsSync(BASELINE) ? JSON.parse(readFileSync(BASELINE, 'utf8')) as Baseline : {};
  const floors = baseline[model] ?? {};

  process.stdout.write(`Golden set · model ${model} · ${tasks.join(', ')}\n`);
  const results: TaskResult[] = [];
  const runs = Math.max(1, Number(arg('runs') ?? MIN_RUNS));
  const taskRuns: Partial<Record<GoldenTask, number>> = {};
  for (const task of tasks) {
    const rounds: TaskResult[] = [];
    const count = runsFor(task, runs);
    taskRuns[task] = count;
    for (let round = 0; round < count; round++) {
      rounds.push(await runGoldenTask(task, files, { model, env, triager, client: allGateway && gatewayClient ? gatewayClient : client, ...(gatewayClient ? { gatewayClient } : {}), concurrency: Number(arg('concurrency') ?? 4) }));
    }
    const result = count === 1 ? rounds[0]! : averaged(rounds);
    if (count > 1) process.stdout.write(`\n${task}: các lượt ${rounds.map((r) => r.score).join(', ')}`);
    report(result, floors[task]);
    results.push(result);
  }
  const total = results.reduce((sum, r) => sum + r.costUsd, 0);
  process.stdout.write(`\nTổng chi phí: ${usd(total)} (${vnd(total)}, tỷ giá ${FALLBACK_USD_VND} đ/USD)\n`);
  const slots = [...served.entries()].sort(([a], [b]) => a - b).map(([slot, n]) => `khoá ${slot} × ${n}`);
  process.stdout.write(`Khoá phục vụ: ${slots.length ? slots.join(', ') : 'không lượt gọi nào thành công'}\n`);

  const outDir = join(ROOT, 'eval', 'results');
  mkdirSync(outDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  writeFileSync(join(outDir, `${stamp}-${model}.json`), `${JSON.stringify({ model, at: new Date().toISOString(), costUsd: total, results }, null, 2)}\n`);

  if (process.argv.includes('--write-baseline')) {
    baseline[model] = { ...floors, ...Object.fromEntries(results.map((r) => [r.task, r.score])) };
    writeFileSync(BASELINE, `${JSON.stringify(baseline, null, 2)}\n`);
    process.stdout.write(`Đã ghi mức nền cho ${model} vào eval/baseline.json\n`);
    // A new floor is not a pass: the gate needs a later run, without this flag, that holds against it (RT-0521).
    process.stdout.write(`Chưa ghi ${PASS_FILE}: chạy lại không kèm --write-baseline để cổng nhận.\n`);
    return;
  }
  const dropped = results.filter((r) => floors[r.task] === undefined || r.score < floors[r.task]! - tolerance(r));
  if (dropped.length) {
    process.stdout.write(`\nTỤT ĐIỂM hoặc chưa có mức nền: ${dropped.map((r) => `${r.task} ${r.score} < ${floors[r.task] ?? '—'}`).join(', ')}\n`);
    process.stdout.write(`Cổng golden set (RT-0521) vẫn chặn: ${PASS_FILE} không được ghi.\n`);
    process.exitCode = 1;
    return;
  }
  recordPass(model, runs, results, floors, only, taskRuns);
}

/**
 * RT-0521: a full run on the default model with every task at or above its floor records the fingerprint of the guarded
 * files in eval/golden-pass.json; scripts/golden-gate.mjs (run by the deploy) refuses any other fingerprint.
 */
function recordPass(
  model: string, runs: number, results: TaskResult[], floors: Partial<Record<GoldenTask, number>>, only: string | undefined,
  taskRuns: Partial<Record<GoldenTask, number>>,
): void {
  if (only || model !== DEFAULT_MODEL || runs < MIN_RUNS) {
    process.stdout.write(`Chưa ghi ${PASS_FILE}: cổng chỉ nhận lượt trên ${DEFAULT_MODEL}, không dùng --task, trung bình ít nhất ${MIN_RUNS} lượt.\n`);
    return;
  }
  // Tasks not re-run keep their recorded score, runs and fingerprint, but only while that record is still valid for them.
  const old = existsSync(join(ROOT, PASS_FILE)) ? JSON.parse(readFileSync(join(ROOT, PASS_FILE), 'utf8')) as Record<string, any> : {};
  const rerun = new Set<string>(results.map((r) => r.task));
  const missing = GOLDEN_TASKS.filter((t) => !rerun.has(t) && (old.task_fingerprints?.[t] !== taskFingerprint(t, model) || old.scores?.[t] === undefined));
  if (missing.length) {
    process.stdout.write(`Chưa ghi ${PASS_FILE}: ${missing.join(', ')} chưa có lượt đạt hợp lệ; chạy lại với --all.\n`);
    return;
  }
  const pick = <T,>(fromRun: (t: GoldenTask) => T, fromOld: (t: GoldenTask) => T): Record<string, T> =>
    Object.fromEntries(GOLDEN_TASKS.map((t) => [t, rerun.has(t) ? fromRun(t) : fromOld(t)]));
  const pass = {
    source: 'run', fingerprint: fingerprint(), model, runs, at: new Date().toISOString(),
    task_runs: pick((t) => taskRuns[t], (t) => old.task_runs?.[t]),
    task_fingerprints: Object.fromEntries(GOLDEN_TASKS.map((t) => [t, taskFingerprint(t, model)])),
    scores: pick((t) => results.find((r) => r.task === t)!.score, (t) => old.scores[t]),
    baseline: floors,
  };
  writeFileSync(join(ROOT, PASS_FILE), `${JSON.stringify(pass, null, 2)}\n`);
  process.stdout.write(`Đạt cổng golden set: đã ghi ${PASS_FILE} (commit cùng thay đổi).\n`);
}

main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 2;
});
