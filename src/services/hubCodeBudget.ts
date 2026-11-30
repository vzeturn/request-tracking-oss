import type { Env } from '../env';
import { getSetting } from './settings';

/**
 * RT-1621 (ADR 0165): the budget of one full code job and the jobs one cron run may start, from runtime settings instead
 * of constants. `hub_code_budget` = JSON {steps, minutes, usd}; a missing, unreadable or out-of-range value falls back
 * to the default, and every value is held under a hard ceiling. `hub_code_jobs_per_run` = a whole number. The hub-wide
 * AI budget (dailyBudget, model downgrade) still applies on top of these.
 */

export interface CodeBudget { steps: number; minutes: number; usd: number }

export const CODE_BUDGET_KEY = 'hub_code_budget';
export const JOBS_PER_RUN_KEY = 'hub_code_jobs_per_run';
export const DEFAULT_CODE_BUDGET: Readonly<CodeBudget> = Object.freeze({ steps: 60, minutes: 45, usd: 10 });
// RT-1624: ceilings raised with the runner (performance-4x, 8 jobs) and the top model.
export const CODE_BUDGET_CEILING: Readonly<CodeBudget> = Object.freeze({ steps: 200, minutes: 120, usd: 40 });
const FLOOR: Readonly<CodeBudget> = Object.freeze({ steps: 4, minutes: 2, usd: 0.1 });
export const DEFAULT_JOBS_PER_RUN = 4;
export const JOBS_PER_RUN_CEILING = 8;

const pick = (value: unknown, key: keyof CodeBudget): number => {
  const n = typeof value === 'number' ? value : typeof value === 'string' && value.trim() !== '' ? Number(value) : NaN;
  if (!Number.isFinite(n) || n < FLOOR[key]) return DEFAULT_CODE_BUDGET[key];
  const capped = Math.min(n, CODE_BUDGET_CEILING[key]);
  return key === 'usd' ? capped : Math.floor(capped);
};

export function parseCodeBudget(raw: string): CodeBudget {
  let stored: Record<string, unknown> = {};
  if (raw.trim()) {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) stored = parsed as Record<string, unknown>;
      else console.warn(JSON.stringify({ event: 'hub_code_budget_invalid', reason: 'not an object' }));
    } catch (error) {
      console.warn(JSON.stringify({ event: 'hub_code_budget_invalid', reason: String(error).slice(0, 200) }));
    }
  }
  return { steps: pick(stored.steps, 'steps'), minutes: pick(stored.minutes, 'minutes'), usd: pick(stored.usd, 'usd') };
}

export function parseJobsPerRun(raw: string): number {
  const n = raw.trim() === '' ? NaN : Number(raw);
  if (!Number.isInteger(n) || n < 1) return DEFAULT_JOBS_PER_RUN;
  return Math.min(n, JOBS_PER_RUN_CEILING);
}

export const loadCodeBudget = async (env: Env): Promise<CodeBudget> => parseCodeBudget(await getSetting(env, CODE_BUDGET_KEY));
export const loadJobsPerRun = async (env: Env): Promise<number> => parseJobsPerRun(await getSetting(env, JOBS_PER_RUN_KEY));
