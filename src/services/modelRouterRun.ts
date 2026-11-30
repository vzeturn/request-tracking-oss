import type { Env } from '../env';
import { suggestModelRoute, type RouterPromptInput } from '../ai/modelRouter';
import { jobRoute } from '../ai/models';
import type { OpsClient } from '../ai/opsAgent';
import { requestCode } from '../shared';
import { dailyBudget, recordUsage } from './aiusage';
import { isStaff, type Ctx } from './context';
import { laneOf, routeMisses } from './laneFit';
import { loadLaneTuning } from './laneTuning';
import { routerStatus, floorOf, guardSuggestion, parsePaths, recommend, riskOf, suggestionOf, withGuardHits, type RouterStatus } from './modelRouter';
import { isFirstAccepted, refreshOutcomes } from './outcomeLedger';
import { ruleReadings, type WorkEffort, type WorkModel } from './workRouting';

/**
 * Model router runs (RT-1526, ADR 0164): the cron that gives each open request one Haiku reading, the report the owner
 * reads before switching the router on, and the route the iMac watcher sees on list_requests.
 */

/** Requests read per cron run; one Haiku call each (about $0.0003). */
const PER_RUN = 8;
const DAY_MS = 86_400_000;

export interface RouterRunReport { calls: number; read: number; failed: number; cost_usd: number; skipped?: 'off' | 'no_key' | 'budget' }

interface Candidate { id: number; status: string; knowledge: string; paths: string; requires_imac: number }

/**
 * Cron `model_router`: up to 8 requests (approved and in progress first, then submitted ones the pre-review has read)
 * without a reading get one. An unusable answer is stored as failed and not asked again; an API error stops the run and
 * the request is read on a later run.
 */
export async function runModelRouter(env: Env, now: number, client: OpsClient | null): Promise<RouterRunReport> {
  const report: RouterRunReport = { calls: 0, read: 0, failed: 0, cost_usd: 0 };
  const setting = (await routerStatus(env, now)).mode;
  if (setting === 'off') return { ...report, skipped: 'off' };
  if (!client) return { ...report, skipped: 'no_key' };
  const { results } = await env.DB.prepare(
    `SELECT r.id, r.status, COALESCE(k.summary, '') AS knowledge, COALESCE(w.paths, '') AS paths, r.requires_imac
       FROM requests r
       LEFT JOIN project_knowledge k ON k.project_id = r.project_id
       LEFT JOIN work_scopes w ON w.request_id = r.id
      WHERE (r.status IN ('approved', 'in_progress')
             OR (r.status = 'submitted' AND EXISTS (SELECT 1 FROM triage t WHERE t.request_id = r.id AND t.state = 'ok')))
        AND NOT EXISTS (SELECT 1 FROM model_router_triage m WHERE m.request_id = r.id)
      ORDER BY CASE r.status WHEN 'approved' THEN 0 WHEN 'in_progress' THEN 1 ELSE 2 END, r.id DESC
      LIMIT ?`,
  ).bind(PER_RUN).all<Candidate>();
  if (results.length === 0) return report;
  if (!(await dailyBudget(env, 'triage', now)).ok) return { ...report, skipped: 'budget' };
  const byId = new Map(results.map((c) => [c.id, c]));
  const [readings, misses, tuning] = await Promise.all([ruleReadings(env, results.map((c) => c.id)), routeMisses(env, results.map((c) => c.id)), loadLaneTuning(env, now)]);
  for (const { row, input, rule, locked } of readings) {
    const candidate = byId.get(row.id)!;
    const paths = parsePaths(candidate.paths, row.id);
    const risk = riskOf({ ...input, paths, rule_tier: rule.tier });
    const prompt: RouterPromptInput = {
      code: requestCode(row.id), project: row.project_id, type: row.type, priority: row.priority, severity: row.severity ?? '',
      title: row.title, description: row.description ?? '', knowledge: candidate.knowledge, pre_tier: row.t_tier ?? '', pre_risks: row.t_risks ?? '',
      scope_paths: paths, rule: { tier: rule.tier, model: rule.model, effort: rule.effort }, risk_hits: risk.hits,
      misses: misses.get(row.id) ?? [],
    };
    let answer;
    try {
      answer = await suggestModelRoute(client, env, prompt);
    } catch (error) {
      console.error(JSON.stringify({ event: 'model_router_triage_failed', request_id: row.id, error: String(error) }));
      break;
    }
    report.calls += 1;
    if (answer.usage) await recordUsage(env, 'triage', answer.usage, jobRoute('modelRouter.triage', answer.model));
    const cost = answer.usage?.costUsd ?? 0;
    report.cost_usd += cost;
    // RT-1624: the guard reads the router's own reason; the lane fit picks the lane that finishes the request.
    const guard = guardSuggestion(suggestionOf(answer.value));
    const suggestion = guard.suggestion;
    const guarded = withGuardHits(risk, guard.hits);
    const rec = recommend(rule, floorOf(rule, locked, guarded.risky), guarded, suggestion);
    const fit = suggestion
      ? laneOf({
        task_class: suggestion.task_class, risky: rec.risky, hits: rec.hits, confidence: suggestion.confidence, est_hours: suggestion.est_hours,
        slices: suggestion.slices, requires_imac: Number(candidate.requires_imac) === 1, excluded: (misses.get(row.id) ?? []).map((m) => m.lane),
        misses: (misses.get(row.id) ?? []).length, min_confidence: tuning.min_confidence, max_misses: tuning.max_misses,
      })
      : null;
    await env.DB.prepare(
      `INSERT INTO model_router_triage (request_id, state, task_class, model, effort, confidence, reason, risky, risk_hits, rec_model, rec_effort,
         call_model, cost_usd, created_at, lane, est_hours, slices) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (request_id) DO NOTHING`,
    ).bind(row.id, suggestion ? 'ok' : 'failed', fit?.task_class ?? '', suggestion?.model ?? '', suggestion?.effort ?? '', suggestion?.confidence ?? 0,
      suggestion?.reason ?? `no usable answer (${answer.stop})`, rec.risky ? 1 : 0, JSON.stringify(rec.hits), rec.model, rec.effort, answer.model, cost,
      new Date(now).toISOString(), fit?.lane ?? 'session', fit?.est_hours ?? null, fit?.slices ?? null).run();
    console.info(JSON.stringify({ event: 'lane_fit', request_id: row.id, lane: fit?.lane ?? 'session', reason: fit?.reason ?? 'no reading' }));
    if (suggestion) report.read += 1;
    else report.failed += 1;
  }
  report.cost_usd = Math.round(report.cost_usd * 1e6) / 1e6;
  console.info(JSON.stringify({ event: 'model_router_run', mode: setting, ...report }));
  return report;
}

// ---- Report ----

/** Relative price of a model × effort (list $/MTok out: Haiku 0.5, Sonnet 10, Opus 20, Fable 40; effort multiplies tokens). */
const MODEL_UNITS: Record<string, number> = { haiku: 0.05, sonnet: 1, opus: 2, fable: 4 };
const EFFORT_UNITS: Record<string, number> = { low: 0.6, medium: 1, high: 1.6, xhigh: 2.4 };
const units = (model: string, effort: string): number => (MODEL_UNITS[model] ?? 1) * (EFFORT_UNITS[effort] ?? 1);

interface DecisionRow { request_id: number; mode: string; risky: number; suggested_model: string; rec_model: string; rec_effort: string; actual_model: string; actual_effort: string }
interface LedgerRow {
  task_class: string; outcome: string; rework: number; failed_rounds: number; accept_state: string; cost_usd: number; tokens: number; reopens: number;
}
export interface ClassStat {
  task_class: string; handovers: number; delivered: number; first_accepted: number; success_pct: number | null; cost_usd: number;
  cost_per_completed_usd: number | null; tokens: number; reopens: number; accept_checked: number; accept_pass_pct: number | null;
}

const pct = (n: number, d: number): number | null => (d > 0 ? Math.round((n / d) * 1000) / 10 : null);
const usd = (n: number): number => Math.round(n * 10_000) / 10_000;

/** Pure: cost per completed task by the router's task class (completed = first-time accepted, the bar). */
export function byClass(rows: readonly LedgerRow[]): ClassStat[] {
  const classes = [...new Set(rows.map((r) => r.task_class || '(none)'))].sort();
  return classes.map((task_class) => {
    const mine = rows.filter((r) => (r.task_class || '(none)') === task_class);
    const done = mine.filter((r) => isFirstAccepted({ outcome: r.outcome as 'delivered', rework: r.rework, failed_rounds: r.failed_rounds, accept_state: r.accept_state })).length;
    const settled = mine.filter((r) => r.outcome !== 'open').length;
    const checked = mine.filter((r) => r.accept_state === 'pass' || r.accept_state === 'fail' || r.accept_state === 'missing_evidence');
    const cost = mine.reduce((s, r) => s + r.cost_usd, 0);
    return {
      task_class, handovers: mine.length, delivered: mine.filter((r) => r.outcome === 'delivered').length, first_accepted: done,
      success_pct: pct(done, settled), cost_usd: usd(cost), cost_per_completed_usd: done > 0 ? usd(cost / done) : null,
      tokens: mine.reduce((s, r) => s + r.tokens, 0), reopens: mine.reduce((s, r) => s + r.reopens, 0),
      accept_checked: checked.length, accept_pass_pct: pct(checked.filter((r) => r.accept_state === 'pass').length, checked.length),
    };
  });
}

export interface ModelRouterReport extends RouterStatus {
  days: number;
  decisions: { total: number; risky: number; with_reading: number; same: number; rec_cheaper: number; rec_dearer: number; rec_cost_ratio: number | null };
  triage: { ok: number; failed: number; cost_usd: number };
  by_class: ClassStat[];
  note: string;
}

/** Read only (staff): the router's setting and progress to 50, how its recommendations compare, and cost per completed task by class. */
export async function modelRouterReport(env: Env, args: { days?: unknown }, now = Date.now()): Promise<ModelRouterReport> {
  const days = Math.min(90, Math.max(1, Math.floor(Number(args.days) || 30)));
  const since = new Date(now - days * DAY_MS).toISOString();
  await refreshOutcomes(env, now);
  const [status, decisions, ledger, triage] = await Promise.all([
    routerStatus(env, now),
    env.DB.prepare(
      `SELECT request_id, mode, risky, suggested_model, rec_model, rec_effort, actual_model, actual_effort FROM model_router_decisions WHERE decided_at >= ?`,
    ).bind(since).all<DecisionRow>(),
    env.DB.prepare(
      'SELECT task_class, outcome, rework, failed_rounds, accept_state, cost_usd, tokens, reopens FROM dispatch_outcomes WHERE granted_at >= ?',
    ).bind(since).all<LedgerRow>(),
    env.DB.prepare(
      `SELECT SUM(CASE WHEN state = 'ok' THEN 1 ELSE 0 END) AS ok, SUM(CASE WHEN state = 'failed' THEN 1 ELSE 0 END) AS failed,
              COALESCE(SUM(cost_usd), 0) AS cost FROM model_router_triage WHERE created_at >= ?`,
    ).bind(since).first<{ ok: number | null; failed: number | null; cost: number }>(),
  ]);
  const rows = decisions.results;
  const read = rows.filter((d) => d.suggested_model !== '');
  const recUnits = read.reduce((s, d) => s + units(d.rec_model, d.rec_effort), 0);
  const actualUnits = read.reduce((s, d) => s + units(d.actual_model, d.actual_effort), 0);
  const cmp = (d: DecisionRow) => units(d.rec_model, d.rec_effort) - units(d.actual_model, d.actual_effort);
  return {
    ...status, days,
    decisions: {
      total: rows.length, risky: rows.filter((d) => d.risky === 1).length, with_reading: read.length,
      same: read.filter((d) => d.rec_model === d.actual_model && d.rec_effort === d.actual_effort).length,
      rec_cheaper: read.filter((d) => cmp(d) < 0).length, rec_dearer: read.filter((d) => cmp(d) > 0).length,
      rec_cost_ratio: actualUnits > 0 ? Math.round((recUnits / actualUnits) * 100) / 100 : null,
    },
    triage: { ok: Number(triage?.ok ?? 0), failed: Number(triage?.failed ?? 0), cost_usd: usd(Number(triage?.cost ?? 0)) },
    by_class: byClass(ledger.results),
    note: 'completed = first-time accepted (delivered, no failed review round, not reopened, acceptance check not short); cost_per_completed = all cost of the class ÷ completed, rework included. rec_cost_ratio = list-price units of the recommendations ÷ those of the routes really used (below 1: the router is cheaper).',
  };
}

// ---- What the iMac watcher sees ----

export interface ModelRouteHint { model: WorkModel; effort: WorkEffort; applied: boolean; risky: boolean }

/**
 * list_requests for the AI (staff only, never a partner): each request with a reading carries `model_route`, the
 * recommendation inside the floor; `applied` says the router is on (the watcher uses it) or shadow (it only logs it).
 */
export async function withModelRoutes<T extends { id: number }>(ctx: Ctx, list: T[], now = Date.now()): Promise<Array<T & { model_route?: ModelRouteHint }>> {
  if (!isStaff(ctx) || list.length === 0) return list;
  const mode = (await routerStatus(ctx.env, now)).mode;
  if (mode === 'off') return list;
  const hints = new Map<number, ModelRouteHint>();
  for (let i = 0; i < list.length; i += 90) {
    const ids = list.slice(i, i + 90).map((r) => r.id);
    const { results } = await ctx.env.DB.prepare(
      `SELECT request_id, rec_model, rec_effort, risky FROM model_router_triage WHERE rec_model <> '' AND request_id IN (${ids.map(() => '?').join(',')})`,
    ).bind(...ids).all<{ request_id: number; rec_model: WorkModel; rec_effort: WorkEffort; risky: number }>();
    for (const r of results) hints.set(r.request_id, { model: r.rec_model, effort: r.rec_effort, applied: mode === 'on', risky: r.risky === 1 });
  }
  return list.map((r) => (hints.has(r.id) ? { ...r, model_route: hints.get(r.id)! } : r));
}
