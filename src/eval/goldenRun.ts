import type { Env } from '../env';
import { runAcceptModel } from '../ai/acceptCheck';
import { triageHealth } from '../ai/healthCheck';
import type { OpsClient } from '../ai/opsAgent';
import { judgeSignals } from '../ai/signalJudge';
import type { Triager } from '../ai/triager';
import {
  acceptTaskOf, scoreAccept, scoreHealth, scoreSignals, scoreTriage, triageBriefOf,
  type AcceptCase, type GoldenTask, type HealthCase, type SignalsCase, type TriageFile,
} from './golden';

/** Runs a golden task on one model and adds up score and cost (RT-0506). The model clients are passed in. */

export interface CaseResult {
  id: string;
  score: number;
  misses: string[];
  costUsd: number;
  escalateMatch?: boolean | null;
  error?: string;
}

export interface TaskResult {
  task: GoldenTask;
  model: string;
  cases: CaseResult[];
  /** Mean case score × 100, one decimal. */
  score: number;
  costUsd: number;
  /** Health only: share of cases with an expected escalate flag where the model agreed, × 100. */
  escalateAgreement?: number;
}

export interface GoldenDeps {
  model: string;
  env: Env;
  triager: Triager;
  client: OpsClient;
  /** Client that prefers the gateway key; accept and health use it (as the hub does). Defaults to `client`. */
  gatewayClient?: OpsClient;
  /** Cases run at once; small so a run stays under the API rate limits. */
  concurrency?: number;
}

export type GoldenFiles = {
  triage: TriageFile;
  accept: { cases: AcceptCase[] };
  signals: { cases: SignalsCase[] };
  health: { cases: HealthCase[] };
};

async function pool<T, R>(items: T[], size: number, work: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const lane = async (): Promise<void> => {
    while (next < items.length) {
      const index = next++;
      out[index] = await work(items[index]!, index);
    }
  };
  await Promise.all(Array.from({ length: Math.min(size, items.length) }, lane));
  return out;
}

/** A failed call is a zero for that case, with the error kept, never a crash of the whole run. */
async function guarded(id: string, run: () => Promise<CaseResult>): Promise<CaseResult> {
  try {
    return await run();
  } catch (error) {
    return { id, score: 0, misses: ['lỗi gọi model'], costUsd: 0, error: error instanceof Error ? error.message : String(error) };
  }
}

function caseRunner(task: GoldenTask, files: GoldenFiles, deps: GoldenDeps): { ids: string[]; run: (index: number) => Promise<CaseResult> } {
  switch (task) {
    case 'triage':
      return {
        ids: files.triage.cases.map((c) => c.id),
        run: async (i) => {
          const item = files.triage.cases[i]!;
          const outcome = await deps.triager(triageBriefOf(files.triage, i));
          return { id: item.id, ...scoreTriage(item.expect, outcome.verdict), costUsd: outcome.costUsd };
        },
      };
    case 'accept':
      return {
        ids: files.accept.cases.map((c) => c.id),
        run: async (i) => {
          const item = files.accept.cases[i]!;
          const run = await runAcceptModel(deps.gatewayClient ?? deps.client, deps.model, acceptTaskOf(item, i));
          return { id: item.id, ...scoreAccept(item.expect, run.verdict), costUsd: run.costUsd };
        },
      };
    case 'signals':
      return {
        ids: files.signals.cases.map((c) => c.id),
        run: async (i) => {
          const item = files.signals.cases[i]!;
          const answer = await judgeSignals(deps.client, deps.env, item.snapshot);
          return { id: item.id, ...scoreSignals(item.expect, answer.value), costUsd: answer.usage?.costUsd ?? 0 };
        },
      };
    case 'health':
      return {
        ids: files.health.cases.map((c) => c.id),
        run: async (i) => {
          const item = files.health.cases[i]!;
          const answer = await triageHealth(deps.gatewayClient ?? deps.client, deps.env, item.snapshot);
          return { id: item.id, ...scoreHealth(item.expect, answer.value), costUsd: answer.usage?.costUsd ?? 0 };
        },
      };
  }
}

export function summarise(task: GoldenTask, model: string, cases: CaseResult[]): TaskResult {
  const mean = cases.length ? cases.reduce((sum, c) => sum + c.score, 0) / cases.length : 0;
  const result: TaskResult = {
    task, model, cases,
    score: Math.round(mean * 1000) / 10,
    costUsd: cases.reduce((sum, c) => sum + c.costUsd, 0),
  };
  const judged = cases.filter((c) => c.escalateMatch !== undefined && c.escalateMatch !== null);
  if (task === 'health' && judged.length) {
    result.escalateAgreement = Math.round((judged.filter((c) => c.escalateMatch).length / judged.length) * 1000) / 10;
  }
  return result;
}

export async function runGoldenTask(task: GoldenTask, files: GoldenFiles, deps: GoldenDeps): Promise<TaskResult> {
  const { ids, run } = caseRunner(task, files, deps);
  const cases = await pool(ids, deps.concurrency ?? 4, (id, index) => guarded(id, () => run(index)));
  return summarise(task, deps.model, cases);
}
