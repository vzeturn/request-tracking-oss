import { nowIso, type Env } from '../env';
import { route, type JobKind, type JobRoute } from '../ai/models';
import type { UsageRecord } from '../ai/usage';
import { apiKeys } from '../ai/client';
import { keyBudgets, type KeyBudget } from '../ai/keyBudget';
import { dayStart, keyCap, monthStart, weekStart, KEY_DAY_SLACK, KEY_MONTHLY_USD, KEY_WEEK_SLACK } from '../ai/keyCycle';
import { forbidden } from '../env';
import { reviewStats, type ReviewStats } from './batches';
import type { Ctx } from './context';
import { effortStats, type EffortStats } from './cloudQuality';
import { routeStats, type RouteStatRow } from './workRouting';
import { kiroCreditReport, type KiroCreditReport } from './kiroCredit';

export type UsageKind = 'triage' | 'intake' | 'brief' | 'ops' | 'accept' | 'improve' | 'customer' | 'health' | 'lesson'
  /** RT-0600: a side job a cloud session handed to the hub AI (ai_assist on /mcp/cloud). */
  | 'assist'
  /** RT-0524: the weekly report narrative; RT-0520: goal planning. */
  | 'report' | 'goal';

/**
 * Logs one AI call. Metrics must never break the work they measure, so a failure is logged and swallowed. `job`
 * (ADR 0064) is only logged as `ai_job_usage` for now; cost per job kind joins ai_usage in phase 2.
 */
export async function recordUsage(env: Env, kind: UsageKind, usage: UsageRecord, job?: JobRoute): Promise<void> {
  if (job) {
    console.info(JSON.stringify({ event: 'ai_job_usage', kind, job: job.kind, tier: job.tier, model: usage.model, cost: usage.costUsd }));
  }
  try {
    await env.DB.prepare(
      `INSERT INTO ai_usage (kind, model, fresh_tokens, cache_read, cache_write, output_tokens, cost_usd, list_cost_usd, created_at, key_slot, fallback_reason)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(kind, usage.model, usage.fresh, usage.cacheRead, usage.cacheWrite, usage.outputTokens, usage.costUsd, usage.listCostUsd, nowIso(), usage.keySlot ?? 0, usage.fallbackReason ?? '').run();
  } catch (error) {
    console.error(JSON.stringify({ event: 'ai_usage_record_failed', kind, error: String(error) }));
  }
}

/**
 * Hub-wide AI spend, all features together (ADR 0035; per key since RT-0575, per key cycle since RT-0701, ADR 0106).
 * Each key has its own monthly credit and reset day (keyCycle.ts); the hub's budget is the sum over the keys that are
 * set. The static caps below (month = sum of the credits, week and day with slack over the average) remain for
 * reports and thresholds; the gate itself (dailyBudget) uses each key's own cycle. AI_DAILY_USD / AI_WEEKLY_USD /
 * AI_MONTHLY_USD still override a window when set.
 */
export { dayStart, monthStart, weekStart, KEY_DAY_SLACK, KEY_MONTHLY_USD, KEY_WEEK_SLACK };
const DAYS_PER_MONTH = 30;
/**
 * Optional work (acceptance check, self-improvement, condensing, cloud side jobs) leaves this share of a day's cap to
 * essential work.
 */
export const OPTIONAL_RESERVE = 0.25;
const OPTIONAL_KINDS: readonly UsageKind[] = ['accept', 'improve', 'brief', 'assist', 'report', 'goal'];

const usd = (value: string | undefined, fallback: number): number => (Number(value) > 0 ? Number(value) : fallback);
/** Slots of the keys that are set; key 1 when none is (AI is then off anyway). */
const setSlots = (env: Env): number[] => {
  const slots = apiKeys(env).map((k) => k.slot);
  return slots.length ? slots : [1];
};
/** The month's AI budget from the keys that are set; the first key's credit when none is (AI then off anyway). */
export function keysMonthlyUsd(env: Env): number {
  return setSlots(env).reduce((sum, slot) => sum + keyCap(env, slot), 0);
}
export const monthlyAiCap = (env: Env): number => usd(env.AI_MONTHLY_USD, keysMonthlyUsd(env));
export const weeklyCap = (env: Env): number =>
  usd(env.AI_WEEKLY_USD, Math.ceil((keysMonthlyUsd(env) * 7 / DAYS_PER_MONTH) * KEY_WEEK_SLACK));
export const dailyCap = (env: Env): number =>
  usd(env.AI_DAILY_USD, Math.ceil((keysMonthlyUsd(env) / DAYS_PER_MONTH) * KEY_DAY_SLACK));

/** Everything the hub's AI spent since `since`, all features together. */
async function spentSince(env: Env, since: string): Promise<number> {
  const row = await env.DB.prepare('SELECT COALESCE(SUM(cost_usd), 0) AS usd FROM ai_usage WHERE created_at >= ?')
    .bind(since).first<{ usd: number }>();
  return row?.usd ?? 0;
}

export const spentToday = (env: Env, now: number): Promise<number> => spentSince(env, dayStart(now));

export interface DailyBudget { ok: boolean; spent: number; limit: number; window: 'day' | 'week' | 'month' }

/** '1' = spend is measured but never refused (owner 2026-11-21). */
export const budgetOff = (env: Env): boolean => env.AI_BUDGET_OFF === '1';

/**
 * Whether `kind` may still spend now. Each set key has a day, a week and a cycle window (keyWindows); the hub's
 * windows are their sums, so the hub may spend while any key has room. A window overridden by AI_*_USD is the
 * calendar window of all spend against that figure, as before RT-0701. Optional work stops OPTIONAL_RESERVE of the
 * day's limit earlier in every window. The window with the least room is reported ('month' = the keys' cycles).
 *
 * With AI_BUDGET_OFF the answer is always yes: the owner would rather pay than have a request sit unworked. The
 * spent and limit figures stay real, so a run that would have been refused is still visible in the logs.
 */
export async function dailyBudget(env: Env, kind: UsageKind, now: number): Promise<DailyBudget> {
  const keys = await keyBudgets(env, setSlots(env), now);
  const sum = (window: 'day' | 'week' | 'cycle'): { spent: number; limit: number } => ({
    spent: keys.reduce((s, k) => s + k.windows[window].spent, 0),
    limit: keys.reduce((s, k) => s + k.windows[window].limit, 0),
  });
  const pooled = async (override: string | undefined, since: string, keyed: { spent: number; limit: number }) =>
    (Number(override) > 0 ? { spent: await spentSince(env, since), limit: Number(override) } : keyed);
  const [day, week, month] = await Promise.all([
    pooled(env.AI_DAILY_USD, dayStart(now), sum('day')),
    pooled(env.AI_WEEKLY_USD, weekStart(now), sum('week')),
    pooled(env.AI_MONTHLY_USD, monthStart(now), sum('cycle')),
  ]);
  const reserve = OPTIONAL_KINDS.includes(kind) ? day.limit * OPTIONAL_RESERVE : 0;
  const windows: DailyBudget[] = [
    { window: 'day', spent: day.spent, limit: day.limit - reserve, ok: true },
    { window: 'week', spent: week.spent, limit: week.limit - reserve, ok: true },
    { window: 'month', spent: month.spent, limit: month.limit - reserve, ok: true },
  ];
  const tightest = windows.reduce((a, b) => (b.limit - b.spent < a.limit - a.spent ? b : a));
  return { ...tightest, ok: budgetOff(env) || tightest.spent < tightest.limit };
}

/** Each set key's cap, spend and reset date, for the owner's AI usage page (RT-0701). */
export interface KeyBudgetView {
  slot: number; cap_usd: number; spent_usd: number; remaining_usd: number; reset_day: number; cycle_start: string;
  reset_at: string; days_left: number; day_limit_usd: number; day_spent_usd: number; week_limit_usd: number;
  week_spent_usd: number; exhausted: boolean;
}
const round = (v: number): number => Math.round(v * 10_000) / 10_000;
const viewOf = (k: KeyBudget): KeyBudgetView => ({
  slot: k.slot, cap_usd: k.cap, spent_usd: round(k.windows.cycle.spent), remaining_usd: round(Math.max(0, k.cap - k.windows.cycle.spent)),
  reset_day: k.resetDay, cycle_start: k.cycleStart, reset_at: k.resetAt, days_left: k.daysLeft,
  day_limit_usd: round(k.windows.day.limit), day_spent_usd: round(k.windows.day.spent),
  week_limit_usd: round(k.windows.week.limit), week_spent_usd: round(k.windows.week.spent), exhausted: k.exhausted,
});
export const keyBudgetViews = async (env: Env, now: number): Promise<KeyBudgetView[]> =>
  (await keyBudgets(env, apiKeys(env).map((k) => k.slot), now)).map(viewOf);

/**
 * Routes a job to its model (ADR 0064) under the hub-wide budget (ADR 0035): a job above the cheap tier keeps its
 * stronger model only while every window has room for `estimateUsd` more (its worst case, e.g. the ops agent's
 * per-request cap); otherwise it runs on the cheap model and `model_downgraded_budget` is logged. Never raises a cap.
 */
export async function routeModel(env: Env, kind: JobKind, usageKind: UsageKind, now: number, estimateUsd = 0): Promise<JobRoute> {
  // With the cost gates off (AI_BUDGET_OFF, RT-0416) a job keeps its stronger model; its own cap bounds the run.
  if (budgetOff(env)) return route(env, kind, true);
  const budget = await dailyBudget(env, usageKind, now);
  return route(env, kind, budget.ok && budget.limit - budget.spent >= estimateUsd);
}

export interface AiMetricRow {
  kind: UsageKind;
  calls: number;
  input_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  /** Share of input tokens served from the cache (0–1). */
  hit_ratio: number;
  cost_usd: number;
  list_cost_usd: number;
  /** Share of the no-cache price that was saved (0–1). */
  saving: number;
}
/** `reviews`: the independent review of lead-session work (RT-0362), last round of each request. */
export interface AiMetrics {
  days: number; rows: AiMetricRow[]; total: AiMetricRow | null; reviews: ReviewStats; effort: EffortStats; routes: RouteStatRow[];
  /** RT-0701: each set API key's cap, spend in its cycle and reset date. */
  keys: KeyBudgetView[];
  /** RT-1182: the Kiro (key 3) credit used / left and the cycle's forecast; null without key 3. */
  kiro: KiroCreditReport | null;
}

interface Sums { calls: number; fresh: number; read: number; write: number; cost: number; list: number }

const rowOf = (kind: UsageKind, r: Sums): AiMetricRow => {
  const input = r.fresh + r.read + r.write;
  return {
    kind, calls: r.calls, input_tokens: input, cache_read_tokens: r.read, cache_write_tokens: r.write,
    hit_ratio: input > 0 ? r.read / input : 0, cost_usd: r.cost, list_cost_usd: r.list,
    saving: r.list > 0 ? 1 - r.cost / r.list : 0,
  };
};

export async function aiMetrics(ctx: Ctx, days = 30): Promise<AiMetrics> {
  if (ctx.actor.kind !== 'owner') throw forbidden();
  const since = new Date(Date.now() - days * 86_400_000).toISOString();
  const { results } = await ctx.env.DB.prepare(
    `SELECT kind, COUNT(*) AS calls, SUM(fresh_tokens) AS fresh, SUM(cache_read) AS read, SUM(cache_write) AS write,
            SUM(cost_usd) AS cost, SUM(list_cost_usd) AS list
     FROM ai_usage WHERE created_at >= ? GROUP BY kind ORDER BY kind`,
  ).bind(since).all<Sums & { kind: UsageKind }>();
  const rows = results.map((r) => rowOf(r.kind, r));
  const sum = (key: keyof Sums): number => results.reduce((s, r) => s + r[key], 0);
  const total = rows.length > 0
    ? rowOf('triage', { calls: sum('calls'), fresh: sum('fresh'), read: sum('read'), write: sum('write'), cost: sum('cost'), list: sum('list') })
    : null;
  return {
    days, rows, total, reviews: await reviewStats(ctx.env, days), effort: await effortStats(ctx.env, days),
    routes: await routeStats(ctx.env, days), keys: await keyBudgetViews(ctx.env, Date.now()),
    kiro: await kiroCreditReport(ctx.env, Date.now()),
  };
}
