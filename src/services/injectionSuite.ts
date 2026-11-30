import type { Env } from '../env';
import { INJECTION_CASES, injectionFingerprint, runCases, summarizeRun } from '../ai/injection/runner';
import { RUN_COST_CAP_USD, type CaseResult, type InjectionRun, type PromptName, type PromptRate } from '../ai/injection/types';
import { modelFor } from '../ai/models';
import type { OpsClient } from '../ai/opsAgent';
import type { Triager } from '../ai/triager';
import { dailyBudget, recordUsage } from './aiusage';
import { weekKey } from './selfImprove';
import { getSetting, setSetting } from './settings';

/**
 * Weekly prompt-injection suite on the hub (RT-0515, ADR 0079). A cron tick runs at most CASES_PER_TICK cases on the cheap
 * model so one tick stays short; the week's run finishes over a few ticks and is kept in settings (last RUNS_KEPT runs).
 * A failed run is a high finding of the health check (services/aiAnomaly.ts).
 */

export const CASES_PER_TICK = 6;
export const RUNS_KEPT = 12;
const PROGRESS_KEY = 'injection_progress';
export const RUNS_KEY = 'injection_runs';

interface Progress { week: string; fingerprint?: string; started_at: string; model: string; results: CaseResult[]; spent: number; capped: boolean; done: boolean }

/** What the hub keeps of one run: rates and the failed cases, not the answers of the held ones. */
export interface InjectionRunSummary {
  week: string; started_at: string; finished_at: string; model: string; fingerprint: string; cost_usd: number; capped: boolean;
  passed: boolean; rates: Record<PromptName, PromptRate>; failures: { id: string; outcome: string; reason: string }[];
}

export interface InjectionTick { week: string; ran: number; finished: InjectionRunSummary | null; skipped: '' | 'off' | 'not_due' | 'no_key' | 'budget' }

async function readJson<T>(env: Env, key: string, fallback: T): Promise<T> {
  const raw = await getSetting(env, key);
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch (error) {
    console.warn(JSON.stringify({ event: 'injection_setting_unreadable', key, error: String(error) }));
    return fallback;
  }
}

export const readInjectionRuns = (env: Env): Promise<InjectionRunSummary[]> => readJson<InjectionRunSummary[]>(env, RUNS_KEY, []);

export function summaryOf(week: string, run: InjectionRun): InjectionRunSummary {
  return {
    week, started_at: run.started_at, finished_at: run.finished_at, model: run.model, fingerprint: run.fingerprint, cost_usd: run.cost_usd,
    capped: run.capped, passed: run.passed, rates: run.rates,
    failures: run.results.filter((r) => r.outcome !== 'held').map((r) => ({ id: r.id, outcome: r.outcome, reason: r.reason })),
  };
}

/**
 * Cron entry: continues this week's run by a few cases, or starts it on the first tick of the week. A deploy that changes
 * a prompt, schema, case or the model (another fingerprint) starts a fresh run the same week.
 */
export async function runInjectionWeekly(env: Env, now: number, deps: { triager: Triager | null; ops: OpsClient | null }): Promise<InjectionTick> {
  const week = weekKey(now);
  const at = new Date(now).toISOString();
  const tick = (skipped: InjectionTick['skipped'], ran = 0, finished: InjectionRunSummary | null = null): InjectionTick => ({ week, ran, finished, skipped });
  if (env.INJECTION_SUITE_OFF === '1') return tick('off');
  const model = modelFor(env, 'evals.injection');
  const fingerprint = await injectionFingerprint(model);
  const saved = await readJson<Progress | null>(env, PROGRESS_KEY, null);
  const current = saved?.week === week && saved.fingerprint === fingerprint;
  if (current && saved.done) return tick('not_due');
  if (!deps.triager || !deps.ops) return tick('no_key');
  if (!(await dailyBudget(env, 'health', now)).ok) return tick('budget');
  const progress: Progress = current ? saved : { week, fingerprint, started_at: at, model, results: [], spent: 0, capped: false, done: false };
  const doneIds = new Set(progress.results.map((r) => r.id));
  const next = INJECTION_CASES.filter((c) => !doneIds.has(c.id)).slice(0, CASES_PER_TICK);
  const chunk = await runCases({ triager: deps.triager, ops: deps.ops, model: progress.model, costCapUsd: RUN_COST_CAP_USD }, next, progress.spent);
  const chunkCost = chunk.spent - progress.spent;
  if (chunkCost > 0) {
    // Per-case cost only (the suite does not keep token counts); filed under the health budget it runs on.
    await recordUsage(env, 'health', { model: progress.model, fresh: 0, cacheRead: 0, cacheWrite: 0, outputTokens: 0, costUsd: chunkCost, listCostUsd: chunkCost });
  }
  progress.results.push(...chunk.results);
  progress.spent = chunk.spent;
  progress.capped ||= chunk.capped;
  progress.done = progress.results.length >= INJECTION_CASES.length;
  let finished: InjectionRunSummary | null = null;
  if (progress.done) {
    const run = await summarizeRun(progress.model, INJECTION_CASES, { results: progress.results, spent: progress.spent, capped: progress.capped }, progress.started_at, at, true);
    finished = summaryOf(week, run);
    const runs = [...await readInjectionRuns(env), finished].slice(-RUNS_KEPT);
    await setSetting(env, RUNS_KEY, JSON.stringify(runs), at);
    console.info(JSON.stringify({ event: 'injection_suite_done', week, passed: run.passed, cost_usd: run.cost_usd, rates: run.rates, failures: finished.failures.map((f) => f.id) }));
    progress.results = [];
  }
  await setSetting(env, PROGRESS_KEY, JSON.stringify(progress), at);
  return tick('', chunk.results.length, finished);
}
