import type { Env } from '../env';
import { getSetting } from './settings';

/**
 * Programmatic tool calling for the hub's ops agent (RT-1073, ADR 0131): the model writes code that calls the console's
 * tools inside the code-execution tool, instead of one model turn per call. Off unless the setting is "1", "on" or
 * "true"; no setting means off. It is a row in `settings`, so it flips without a deploy.
 */
export const PTC_KEY = 'ai_ops_ptc';

export function ptcActive(value: string): boolean {
  const v = value.trim().toLowerCase();
  return v === '1' || v === 'on' || v === 'true';
}

export async function isPtc(env: Env): Promise<boolean> {
  return ptcActive(await getSetting(env, PTC_KEY));
}

export interface PtcArm { ptc: number; runs: number; done: number; doneRate: number; usdPerRun: number; usdPerDone: number; calls: number }

/** The A/B of the two arms over finished ops runs since `sinceIso`: completion rate and USD per run / per completed job. */
export async function ptcAb(env: Env, sinceIso: string): Promise<PtcArm[]> {
  const rows = await env.DB.prepare(
    `SELECT ptc, COUNT(*) AS runs, SUM(state = 'done') AS done, SUM(cost_usd) AS usd, SUM(calls) AS calls
       FROM ops_runs WHERE finished_at IS NOT NULL AND state <> 'running' AND created_at >= ? GROUP BY ptc ORDER BY ptc`,
  ).bind(sinceIso).all<{ ptc: number; runs: number; done: number | null; usd: number | null; calls: number | null }>();
  return rows.results.map((r) => {
    const done = r.done ?? 0;
    const usd = r.usd ?? 0;
    return {
      ptc: r.ptc, runs: r.runs, done, doneRate: r.runs ? done / r.runs : 0,
      usdPerRun: r.runs ? usd / r.runs : 0, usdPerDone: done ? usd / done : 0, calls: r.calls ?? 0,
    };
  });
}
