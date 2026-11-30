import { forbidden, invalid, type Env } from '../env';
import type { Ctx } from './context';
import { getSetting, setSetting } from './settings';
import type { WorkEffort, WorkRoute } from './workRouting';

/**
 * AI cost policy (RT-1532, ADR 0165), from the RT-1530 cost review. Three levers under one runtime setting
 * `ai_cost_policy` (default shadow; an on/off switch carries an expiry and falls back to shadow once it passes):
 * - idle_check: before a cloud session is woken, a code check that the wake still has work (wakePrecheck.ts); on skips a
 *   wake that has none (29% of sessions ended without a request).
 * - opus_cap: a route whose floor is open (not floor-locked, ADR 0135, and not risky by the RT-1526 risk floor) runs
 *   Sonnet at high effort at least instead of Opus. A locked or risky floor is never lowered.
 * - reopen_effort: work of a class whose deliveries are often reopened (dispatch_outcomes) runs one effort step higher.
 * Shadow computes and logs what each lever would do and changes nothing.
 */

export const SETTING_AI_COST_POLICY = 'ai_cost_policy';
export type PolicyMode = 'off' | 'shadow' | 'on';
export type Lever = 'idle_check' | 'opus_cap' | 'reopen_effort';
export const LEVERS: readonly Lever[] = ['idle_check', 'opus_cap', 'reopen_effort'];
export const POLICY_DEFAULTS = { reopen_rate: 0.25, min_samples: 5, window_days: 30 } as const;
const ON_DAYS_DEFAULT = 30;
const DAYS_MAX = 90;
const DAY_MS = 86_400_000;
const EFFORTS: readonly WorkEffort[] = ['low', 'medium', 'high', 'xhigh'];

export interface CostPolicy {
  mode: PolicyMode; until: string | null; note: string; levers: Record<Lever, PolicyMode>;
  reopen_rate: number; min_samples: number; window_days: number;
}

const isMode = (v: unknown): v is PolicyMode => v === 'off' || v === 'shadow' || v === 'on';
const allLevers = (mode: PolicyMode): Record<Lever, PolicyMode> => ({ idle_check: mode, opus_cap: mode, reopen_effort: mode });
const inRange = (v: unknown, lo: number, hi: number, fallback: number): number => {
  const n = typeof v === 'number' ? v : Number.NaN;
  return Number.isFinite(n) && n >= lo && n <= hi ? n : fallback;
};

/** Pure: the setting as stored. Unset, unreadable or unknown is shadow; a switch without an expiry, or past it, is shadow. */
export function parseCostPolicy(raw: string, now: number): CostPolicy {
  const shadow = (note: string): CostPolicy => ({ mode: 'shadow', until: null, note, levers: allLevers('shadow'), ...POLICY_DEFAULTS });
  if (!raw.trim()) return shadow('default');
  let value: Record<string, unknown>;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object');
    value = parsed as Record<string, unknown>;
  } catch (error) {
    console.warn(JSON.stringify({ event: 'ai_cost_policy_unreadable', error: String(error).slice(0, 200) }));
    return shadow('unreadable setting: default');
  }
  const mode = value.mode;
  if (!isMode(mode)) return shadow('unknown mode: default');
  const own = value.levers && typeof value.levers === 'object' ? (value.levers as Record<string, unknown>) : {};
  const levers = allLevers(mode);
  for (const lever of LEVERS) if (isMode(own[lever])) levers[lever] = own[lever] as PolicyMode;
  const until = typeof value.until === 'string' && value.until ? value.until : null;
  if (LEVERS.some((l) => levers[l] !== 'shadow')) {
    if (!until) return shadow('no expiry: default');
    if (Date.parse(until) <= now) return shadow(`expired at ${until}`);
  }
  return {
    mode, until, note: '', levers,
    reopen_rate: inRange(value.reopen_rate, 0.01, 1, POLICY_DEFAULTS.reopen_rate),
    min_samples: inRange(value.min_samples, 1, 1000, POLICY_DEFAULTS.min_samples),
    window_days: inRange(value.window_days, 1, DAYS_MAX, POLICY_DEFAULTS.window_days),
  };
}

export async function costPolicy(env: Env, now: number): Promise<CostPolicy> {
  return parseCostPolicy(await getSetting(env, SETTING_AI_COST_POLICY), now);
}

export interface CostPolicyStatus extends CostPolicy { prone_classes: Array<{ key: string; n: number; rate: number }> }

export async function costPolicyStatus(env: Env, now: number): Promise<CostPolicyStatus> {
  const policy = await costPolicy(env, now);
  const stats = classStats(await reopenRows(env, now, policy.window_days), policy.min_samples);
  const prone = [...stats].filter(([, s]) => s.rate >= policy.reopen_rate).map(([key, s]) => ({ key, n: s.n, rate: Math.round(s.rate * 100) / 100 }));
  return { ...policy, prone_classes: prone };
}

/**
 * Owner (or the iMac AI on the owner's word): mode off | shadow | on for every lever, or for one (`lever`); on/off
 * expires after `days` (default 30, at most 90). Without mode: the status.
 */
export async function setAiCostPolicy(
  ctx: Ctx, args: { mode?: unknown; days?: unknown; lever?: unknown; reopen_rate?: unknown; min_samples?: unknown }, now = Date.now(),
): Promise<CostPolicyStatus> {
  if (ctx.actor.kind !== 'owner' && ctx.actor.id !== 'agent:imac') throw forbidden('Chỉ chủ dự án (hoặc AI iMac theo lời chủ dự án) đổi được.');
  if (args.mode === undefined) return costPolicyStatus(ctx.env, now);
  if (!isMode(args.mode)) throw invalid('mode phải là off, shadow hoặc on.');
  const lever = args.lever === undefined || args.lever === 'all' ? null : args.lever;
  if (lever !== null && !LEVERS.includes(lever as Lever)) throw invalid(`lever phải là all hoặc một trong ${LEVERS.join(', ')}.`);
  const days = args.days === undefined ? ON_DAYS_DEFAULT : Number(args.days);
  if (!Number.isFinite(days) || days < 1 || days > DAYS_MAX) throw invalid(`days phải từ 1 đến ${DAYS_MAX}.`);
  const current = await costPolicy(ctx.env, now);
  const levers = lever ? { ...current.levers, [lever as Lever]: args.mode } : allLevers(args.mode);
  const mode = lever ? current.mode : args.mode;
  const switched = LEVERS.some((l) => levers[l] !== 'shadow');
  const value = {
    mode, levers,
    ...(switched ? { until: new Date(now + Math.floor(days) * DAY_MS).toISOString() } : {}),
    reopen_rate: inRange(args.reopen_rate, 0.01, 1, current.reopen_rate),
    min_samples: inRange(args.min_samples, 1, 1000, current.min_samples),
    window_days: current.window_days,
  };
  await setSetting(ctx.env, SETTING_AI_COST_POLICY, JSON.stringify(value), new Date(now).toISOString());
  console.warn(JSON.stringify({ event: 'ai_cost_policy_set', mode, levers, until: value.until ?? null, by: ctx.actor.id }));
  return costPolicyStatus(ctx.env, now);
}

// ---- Routing levers (pure) ----

const rank = (e: WorkEffort): number => EFFORTS.indexOf(e);

/** Pure: Opus builds or reviews no open-floor route: Sonnet builds at high effort at least, Sonnet reviews. Same object when nothing changes. */
export function capOpus(route: WorkRoute): WorkRoute {
  if (route.model !== 'opus' && route.reviewer !== 'opus') return route;
  const building = route.model === 'opus';
  const effort: WorkEffort = building && rank(route.effort) < rank('high') ? 'high' : route.effort;
  const model = building ? 'sonnet' : route.model;
  const reviewer = route.reviewer === 'opus' ? 'sonnet' : route.reviewer;
  return { ...route, model, effort, reviewer, reason: `${route.reason}; cost policy (RT-1532): open floor, ${route.model}/${route.effort} review ${route.reviewer} -> ${model}/${effort} review ${reviewer}` };
}

/** Pure: one effort step higher for a class often reopened (`key` names it); xhigh stays. Same object when nothing changes. */
export function raiseEffort(route: WorkRoute, key: string): WorkRoute {
  const next = EFFORTS[rank(route.effort) + 1];
  if (!next) return route;
  return { ...route, effort: next, reason: `${route.reason}; cost policy (RT-1532): ${key} often reopened, effort ${route.effort} -> ${next}` };
}

export interface ReopenRow { task_class: string; type: string; n: number; reopened: number }
export interface ClassStat { n: number; reopened: number; rate: number }

/** Pure: reopen rate by task class (`class:<c>`) and by request type (`type:<t>`), only where there are at least `minSamples` deliveries. */
export function classStats(rows: readonly ReopenRow[], minSamples: number): Map<string, ClassStat> {
  const totals = new Map<string, { n: number; reopened: number }>();
  const add = (key: string, row: ReopenRow) => {
    const t = totals.get(key) ?? { n: 0, reopened: 0 };
    totals.set(key, { n: t.n + Number(row.n), reopened: t.reopened + Number(row.reopened) });
  };
  for (const row of rows) {
    if (row.task_class) add(`class:${row.task_class}`, row);
    add(`type:${row.type}`, row);
  }
  const out = new Map<string, ClassStat>();
  for (const [key, t] of totals) if (t.n >= minSamples) out.set(key, { ...t, rate: t.reopened / t.n });
  return out;
}

/** Pure: the often-reopened class a request belongs to, or null. Its task class decides when it has enough deliveries, else its type. */
export function proneClassOf(stats: ReadonlyMap<string, ClassStat>, taskClass: string, type: string, rate: number): string | null {
  const own = taskClass ? stats.get(`class:${taskClass}`) : undefined;
  if (own) return own.rate >= rate ? `class:${taskClass}` : null;
  const byType = stats.get(`type:${type}`);
  return byType && byType.rate >= rate ? `type:${type}` : null;
}

/** Delivered hand-overs of the window by task class and request type, with how many were reopened later. */
async function reopenRows(env: Env, now: number, windowDays: number): Promise<ReopenRow[]> {
  const { results } = await env.DB.prepare(
    `SELECT o.task_class AS task_class, r.type AS type, COUNT(*) AS n,
       SUM(CASE WHEN o.reopens > 0 OR o.rework = 1 THEN 1 ELSE 0 END) AS reopened
     FROM dispatch_outcomes o JOIN requests r ON r.id = o.request_id
     WHERE o.outcome = 'delivered' AND o.granted_at >= ?
     GROUP BY o.task_class, r.type`,
  ).bind(new Date(now - windowDays * DAY_MS).toISOString()).all<ReopenRow>();
  return results;
}

const sameRoute = (a: WorkRoute, b: WorkRoute): boolean => a.model === b.model && a.effort === b.effort && a.reviewer === b.reviewer;

export interface PolicyRouteArgs { request_id: number; type: string; task_class: string; locked: boolean; route: WorkRoute }

/**
 * The route with the routing levers of the policy: those on are applied, those in shadow only logged. `locked` is the
 * floor lock (rule or risk): the Opus cap never touches it; raising effort is always allowed. A failed read never breaks
 * the dispatch: it is logged and the route stands.
 */
export async function applyCostPolicy(env: Env, args: PolicyRouteArgs, now: number): Promise<WorkRoute> {
  try {
    const policy = await costPolicy(env, now);
    const { opus_cap: cap, reopen_effort: effort } = policy.levers;
    let would = args.route;
    let actual = args.route;
    if (cap !== 'off' && !args.locked) {
      would = capOpus(would);
      if (cap === 'on') actual = capOpus(actual);
    }
    if (effort !== 'off') {
      const stats = classStats(await reopenRows(env, now, policy.window_days), policy.min_samples);
      const key = proneClassOf(stats, args.task_class, args.type, policy.reopen_rate);
      if (key) {
        would = raiseEffort(would, key);
        if (effort === 'on') actual = raiseEffort(actual, key);
      }
    }
    if (!sameRoute(would, args.route)) {
      console.info(JSON.stringify({
        event: sameRoute(actual, would) ? 'ai_cost_policy_applied' : 'ai_cost_policy_shadow', request_id: args.request_id, locked: args.locked,
        from: `${args.route.model}/${args.route.effort}/${args.route.reviewer}`, would: `${would.model}/${would.effort}/${would.reviewer}`,
        actual: `${actual.model}/${actual.effort}/${actual.reviewer}`,
      }));
    }
    return actual;
  } catch (error) {
    console.error(JSON.stringify({ event: 'ai_cost_policy_failed', request_id: args.request_id, error: String(error).slice(0, 200) }));
    return args.route;
  }
}
