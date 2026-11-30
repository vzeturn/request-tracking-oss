import type { Env } from '../env';
import { getSetting } from './settings';

/**
 * Dispatch policy of the hub (RT-0678, ADR 0104): how the ready accounts are ordered for a wake. `balanced` wakes the
 * account with the most quota left; `end_of_week` wakes the account whose weekly window resets soonest first, so quota
 * that would expire unused is spent before the account that has a long week ahead. The policy only orders: it never
 * holds an account (holds come from real readings and refusals) and never overrides a mode.
 *
 * `priority` (owner 2026-11-23, RT-0867): chosen with setting `dispatch_policy`=priority on prod; accounts are woken in the order of the setting `dispatch_order`
 * (default "4,3,2,1"); the last account listed is the fallback and gets no work while an account before it is ready
 * with its usage under the spill threshold. It takes work once the others are near their limit, paused or unusable.
 * `scored` (RT-1044, ADR 0125): accounts are ordered by dispatchScoring's score (burn forecast, window resets, reserve)
 * instead of a fixed order; the score is computed by accountLanes.readyTargets, which also leaves out the accounts the
 * score excludes. The code default stays `balanced` so an unset hub keeps the measured behaviour.
 */
export type DispatchPolicy = 'priority' | 'balanced' | 'end_of_week' | 'scored';
export const POLICIES: readonly DispatchPolicy[] = ['priority', 'balanced', 'end_of_week', 'scored'];
export const DEFAULT_POLICY: DispatchPolicy = 'balanced';
export const DEFAULT_ORDER = ['4', '3', '2', '1'];

/** `key` is the account id ('1'..'4') the `priority` policy ranks by. */
export interface Candidate<T> {
  item: T; used: number | null; weekResetsAt: number | null; key?: string;
  /** The `scored` policy's rank (higher first); null = unscored, last. */
  score?: number | null;
}

/** The account order of the `priority` policy: setting `dispatch_order` ("4,3,2,1"), else DEFAULT_ORDER. */
export async function orderOf(env: Env): Promise<string[]> {
  const ids = (await getSetting(env, 'dispatch_order')).split(',').map((s) => s.trim()).filter(Boolean);
  return ids.length > 0 ? ids : DEFAULT_ORDER;
}

export async function policyOf(env: Env): Promise<DispatchPolicy> {
  const raw = (await getSetting(env, 'dispatch_policy')).trim();
  return (POLICIES as readonly string[]).includes(raw) ? (raw as DispatchPolicy) : DEFAULT_POLICY;
}

const byUsed = (a: number | null, b: number | null): number => (a === b ? 0 : a === null ? 1 : b === null ? -1 : a - b);

/**
 * Orders candidates for the policy; stable, an unknown value comes last. Pure. Only `priority` drops a candidate:
 * the fallback (last of `order`) while an earlier-listed candidate is under `spillPct` (no reading counts as under).
 */
export function orderBy<T>(
  policy: DispatchPolicy, candidates: Array<Candidate<T>>, order: string[] = DEFAULT_ORDER, spillPct = 85,
): T[] {
  let sorted = [...candidates];
  if (policy === 'priority') {
    const rank = (c: Candidate<T>): number => { const i = order.indexOf(c.key ?? ''); return i < 0 ? order.length : i; };
    const fallback = order.length > 1 ? order[order.length - 1] : '';
    const near = (c: Candidate<T>): number => (c.used !== null && c.used >= spillPct ? 1 : 0);
    const othersHaveRoom = sorted.some((c) => c.key !== fallback && near(c) === 0);
    if (fallback && othersHaveRoom) sorted = sorted.filter((c) => c.key !== fallback);
    sorted.sort((a, b) => near(a) - near(b) || rank(a) - rank(b)); // accounts with room first, then by the order
  } else if (policy === 'scored') {
    const rank = (c: Candidate<T>): number => c.score ?? Number.NEGATIVE_INFINITY;
    sorted.sort((a, b) => (rank(a) === rank(b) ? 0 : rank(b) > rank(a) ? 1 : -1));
  } else if (policy === 'end_of_week') {
    sorted.sort((a, b) => {
      const reset = byUsed(a.weekResetsAt, b.weekResetsAt);
      return reset !== 0 ? reset : byUsed(a.used, b.used);
    });
  } else {
    sorted.sort((a, b) => byUsed(a.used, b.used));
  }
  return sorted.map((c) => c.item);
}
