import { invalid, forbidden, type Env } from '../env';
import type { Ctx } from './context';
import { isAccountId, modelsOf, type AccountName } from './accountLanes';
import { REWORK_GRACE_MS, isFirstAccepted, refreshOutcomes, type Outcome } from './outcomeLedger';
import { getSetting, setSetting } from './settings';
import { accountTakes, type WorkEffort, type WorkModel, type WorkRoute } from './workRouting';

/**
 * Bandit routing (RT-1045, ADR 0135) on top of routeWork(). The rule route is the safety floor and the bandit never
 * leaves the arms the floor allows: it picks model + effort of the implementer by Thompson sampling, learning from the
 * outcome ledger (RT-1043). Metric: cost per first-time-accepted request (delivered, no failed review round, not reopened);
 * lower is better. The reviewer, the tier and the gates stay the rule's.
 *
 * Floor locked (money/security/legal text, compliance concern, hard/critical/frontier tier, elevated-risk project): only
 * arms at or above the rule's model AND effort. Not locked: any model up to Opus, any effort. Only models the dispatching
 * account has a lane for (accountTakes) are arms. Every decision is one row in bandit_decisions with the per-arm scores.
 */

export const SETTING_ENABLED = 'bandit.enabled';
export const SETTING_EXPLORE = 'bandit.explore';
export const SETTING_STARTED = 'bandit.started_at';
export const DEFAULT_EXPLORE = 0.1;

const MODELS: readonly WorkModel[] = ['haiku', 'sonnet', 'opus', 'fable'];
const EFFORTS: readonly WorkEffort[] = ['low', 'medium', 'high', 'xhigh'];
/** Relative list price of one attempt: the prior of an arm's cost before the ledger has data for it. */
const MODEL_COST: Record<WorkModel, number> = { haiku: 0.25, sonnet: 1, opus: 5, fable: 10 };
const EFFORT_COST: Record<WorkEffort, number> = { low: 0.6, medium: 1, high: 1.6, xhigh: 2.4 };
const BASE_COST_USD = 1; // cost of a sonnet/medium attempt until the ledger shows one
const COST_PRIOR_WEIGHT = 2; // pseudo-attempts the cost prior is worth
const PRIOR_STRENGTH = 4; // pseudo-attempts the acceptance prior is worth
/** Weighted ledger attempts an arm needs before the Thompson branch may choose it; below that it is tried only by exploration. */
export const MIN_OBSERVATIONS = 5;
const LEARN_DAYS = 90;
const LEARN_ROWS = 5000;

export interface Arm { model: WorkModel; effort: WorkEffort }
export interface ArmScore extends Arm {
  /** Expected cost per first-accepted request (USD) from the posterior means. */
  estimate: number;
  /** The Thompson draw the choice was made by. */
  draw: number;
  /** Weighted attempts of the ledger that informed it. */
  n: number;
}
export type BanditMode = 'thompson' | 'explore' | 'rule';
export type Rng = () => number;

export interface BanditSettings { enabled: boolean; explore: number; started_at: string }

const TRUE = new Set(['1', 'true', 'on', 'yes']);
const FALSE = new Set(['0', 'false', 'off', 'no']);

/** Reads the runtime settings. Unset = enabled, explore 0.1; an unreadable value is logged and never widens what the bandit may do. */
export async function banditSettings(env: Env): Promise<BanditSettings> {
  const [enabledRaw, exploreRaw, started] = await Promise.all([getSetting(env, SETTING_ENABLED), getSetting(env, SETTING_EXPLORE), getSetting(env, SETTING_STARTED)]);
  const flag = enabledRaw.trim().toLowerCase();
  let enabled = true;
  if (flag !== '') {
    if (TRUE.has(flag)) enabled = true;
    else if (FALSE.has(flag)) enabled = false;
    else {
      enabled = false; // unreadable switch: the rule route
      console.error(JSON.stringify({ event: 'bandit_setting_unreadable', key: SETTING_ENABLED, value: enabledRaw.slice(0, 40) }));
    }
  }
  let explore = DEFAULT_EXPLORE;
  if (exploreRaw.trim() !== '') {
    const parsed = Number(exploreRaw);
    if (Number.isFinite(parsed) && parsed >= 0 && parsed <= 1) explore = parsed;
    else console.error(JSON.stringify({ event: 'bandit_setting_unreadable', key: SETTING_EXPLORE, value: exploreRaw.slice(0, 40) }));
  }
  return { enabled, explore, started_at: started };
}

/** Stamps bandit.started_at the first time the bandit is on: reads it first and writes only when empty, so it is never overwritten. */
async function stampStarted(env: Env, now: number): Promise<void> {
  if ((await getSetting(env, SETTING_STARTED)) !== '') return;
  const at = new Date(now).toISOString();
  await env.DB.prepare(
    `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
       WHERE settings.value = ''`,
  ).bind(SETTING_STARTED, at, at).run();
}

/** Owner (or the iMac AI on the owner's word) switches the bandit on/off and sets the exploration rate; takes effect on the next routing. */
export async function setBanditSettings(ctx: Ctx, input: { enabled?: unknown; explore?: unknown }, now = Date.now()): Promise<BanditSettings> {
  if (ctx.actor.kind !== 'owner' && ctx.actor.id !== 'agent:imac') throw forbidden('Chỉ chủ dự án (hoặc AI iMac theo lời chủ dự án) đổi được.');
  if (input.enabled !== undefined && typeof input.enabled !== 'boolean') throw invalid('enabled: true hoặc false.');
  if (input.explore !== undefined && (typeof input.explore !== 'number' || !Number.isFinite(input.explore) || input.explore < 0 || input.explore > 1)) {
    throw invalid('explore: số từ 0 đến 1.');
  }
  const at = new Date(now).toISOString();
  if (typeof input.enabled === 'boolean') {
    await setSetting(ctx.env, SETTING_ENABLED, input.enabled ? 'true' : 'false', at);
    if (input.enabled) await stampStarted(ctx.env, now);
  }
  if (typeof input.explore === 'number') await setSetting(ctx.env, SETTING_EXPLORE, String(input.explore), at);
  console.warn(JSON.stringify({ event: 'bandit_settings_changed', by: ctx.actor.id, enabled: input.enabled, explore: input.explore }));
  return banditSettings(ctx.env);
}

// ---- sampling -------------------------------------------------------------------------------------------------

function normal(rng: Rng): number {
  return Math.sqrt(-2 * Math.log(1 - rng())) * Math.cos(2 * Math.PI * rng());
}
/** Gamma(shape, 1) by Marsaglia-Tsang. */
function gamma(shape: number, rng: Rng): number {
  if (shape < 1) return gamma(shape + 1, rng) * Math.pow(1 - rng(), 1 / shape);
  const d = shape - 1 / 3;
  const c = 1 / Math.sqrt(9 * d);
  for (;;) {
    const x = normal(rng);
    const v = (1 + c * x) ** 3;
    if (v <= 0) continue;
    const u = 1 - rng();
    if (Math.log(u) < 0.5 * x * x + d - d * v + d * Math.log(v)) return d * v;
  }
}
export function sampleBeta(a: number, b: number, rng: Rng): number {
  const x = gamma(a, rng);
  const y = gamma(b, rng);
  return x + y > 0 ? x / (x + y) : a / (a + b);
}

// ---- arms -----------------------------------------------------------------------------------------------------

const armKey = (a: Arm): string => `${a.model}/${a.effort}`;
const armCost = (a: Arm): number => MODEL_COST[a.model] * EFFORT_COST[a.effort];

/**
 * The arms the bandit may pick: model x effort, each takeable by the account. Locked: at or above the rule's model and
 * effort (Fable only when the rule already is Fable). Not locked: Haiku to Opus, any effort (Haiku at low/medium only).
 */
export function armsFor(base: Pick<WorkRoute, 'model' | 'effort' | 'reviewer'>, locked: boolean, models: readonly string[] | null): Arm[] {
  const top = base.model === 'fable' ? 'fable' : 'opus';
  const modelFrom = locked ? MODELS.indexOf(base.model) : 0;
  const effortFrom = locked ? EFFORTS.indexOf(base.effort) : 0;
  const arms: Arm[] = [];
  for (const model of MODELS.slice(modelFrom, MODELS.indexOf(top) + 1)) {
    for (const effort of EFFORTS.slice(effortFrom)) {
      if (model === 'haiku' && effort !== 'low' && effort !== 'medium') continue;
      if (accountTakes(models, { model, reviewer: base.reviewer })) arms.push({ model, effort });
    }
  }
  return arms;
}

/** task_class: the model router's reading (RT-1526); empty or absent when there is none. */
export interface Context { project_id: string; req_type: string; pre_tier: string; module: string; task_class?: string }
export interface LearnRow {
  project_id: string; req_type: string; pre_tier: string; module: string; model: string; effort: string;
  outcome: Outcome; cost_usd: number; rework: number; failed_rounds: number; accept_state?: string; task_class?: string;
}

/**
 * How much a ledger row says about this context: the same route tier is the floor of relevance (0.2), then project (0.3),
 * request type (0.2), pre-review tier (0.15) and module (0.15). A row from before the bandit has no type or module and
 * counts for the rest only. The caller has already restricted the rows to the same route tier.
 */
export function relevance(row: Pick<LearnRow, 'project_id' | 'req_type' | 'pre_tier' | 'module' | 'task_class'>, ctx: Context): number {
  const base = 0.2 + (row.project_id === ctx.project_id ? 0.3 : 0) + (row.req_type !== '' && row.req_type === ctx.req_type ? 0.2 : 0)
    + (row.pre_tier !== '' && row.pre_tier === ctx.pre_tier ? 0.15 : 0) + (row.module !== '' && row.module === ctx.module ? 0.15 : 0);
  // RT-1526: when both sides carry the router's task class, a row of another class counts less; without one nothing changes.
  return row.task_class && ctx.task_class && row.task_class !== ctx.task_class ? base * OTHER_CLASS_WEIGHT : base;
}
const OTHER_CLASS_WEIGHT = 0.85;

interface Tally { n: number; accepted: number; cost: number }

/** Prior chance an arm is accepted first time: the rule's arm 0.6, a weaker model or lower effort worse, a stronger one better. */
function priorAcceptance(arm: Arm, rule: Arm): number {
  const p = 0.6 + 0.12 * (MODELS.indexOf(arm.model) - MODELS.indexOf(rule.model)) + 0.05 * (EFFORTS.indexOf(arm.effort) - EFFORTS.indexOf(rule.effort));
  return Math.min(0.85, Math.max(0.15, p));
}

/**
 * Pure: scores every arm from the ledger rows. Each row is weighted by relevance; an arm's acceptance is Beta(prior +
 * accepted, prior + not accepted), its cost per attempt the weighted mean shrunk toward a price prior scaled by what the
 * ledger shows a unit of price costs. Score = cost per attempt / acceptance: sampled for the choice, mean for the estimate.
 */
export function scoreArms(arms: readonly Arm[], rule: Arm, ctx: Context, rows: readonly LearnRow[], rng: Rng): ArmScore[] {
  const tallies = new Map<string, Tally>();
  let spent = 0;
  let priced = 0;
  for (const row of rows) {
    const w = relevance(row, ctx);
    const arm = { model: row.model as WorkModel, effort: row.effort as WorkEffort };
    if (!MODELS.includes(arm.model) || !EFFORTS.includes(arm.effort)) continue;
    spent += w * row.cost_usd;
    priced += w * armCost(arm);
    const t = tallies.get(armKey(arm)) ?? { n: 0, accepted: 0, cost: 0 };
    t.n += w;
    t.cost += w * row.cost_usd;
    if (isFirstAccepted(row)) t.accepted += w;
    tallies.set(armKey(arm), t);
  }
  const unit = priced > 0 ? spent / priced : BASE_COST_USD / armCost({ model: 'sonnet', effort: 'medium' });
  return arms.map((arm) => {
    const t = tallies.get(armKey(arm)) ?? { n: 0, accepted: 0, cost: 0 };
    const p0 = priorAcceptance(arm, rule);
    const a = PRIOR_STRENGTH * p0 + t.accepted;
    const b = PRIOR_STRENGTH * (1 - p0) + (t.n - t.accepted);
    const cost = (t.cost + COST_PRIOR_WEIGHT * unit * armCost(arm)) / (t.n + COST_PRIOR_WEIGHT);
    return { ...arm, estimate: cost / (a / (a + b)), draw: cost / Math.max(1e-6, sampleBeta(a, b, rng)), n: t.n };
  });
}

/**
 * Pure: the arm to use. Explore with probability `explore`: a random allowed arm. Otherwise the lowest Thompson draw among
 * the rule's arm and the arms with at least MIN_OBSERVATIONS of ledger evidence, so with no data the rule's arm stands (the
 * price prior alone never moves work). Null when neither the rule's arm nor an evidenced arm is allowed.
 */
export function chooseArm(scored: readonly ArmScore[], rule: Arm, explore: number, rng: Rng): { arm: ArmScore; mode: BanditMode } | null {
  if (rng() < explore) return { arm: scored[Math.min(scored.length - 1, Math.floor(rng() * scored.length))]!, mode: 'explore' };
  const eligible = scored.filter((s) => armKey(s) === armKey(rule) || s.n >= MIN_OBSERVATIONS);
  if (eligible.length === 0) return null;
  return { arm: eligible.reduce((best, s) => (s.draw < best.draw ? s : best)), mode: 'thompson' };
}

const usd = (n: number): string => n.toFixed(2);
/** The route's reason with the per-arm estimated scores appended (RT-1045: every decision shows what it chose by). */
function reasonOf(base: WorkRoute, mode: BanditMode, locked: boolean, picked: Arm, scored: readonly ArmScore[]): string {
  const floor = locked ? `floor ${base.model}/${base.effort} locked` : 'floor open';
  const scores = scored.map((s) => `${armKey(s)} est $${usd(s.estimate)} draw $${usd(s.draw)} n ${s.n.toFixed(1)}`).join('; ');
  return `${base.reason}; bandit ${mode} chose ${armKey(picked)} (rule ${base.model}/${base.effort}, ${floor}), est cost per first-accepted: ${scores}`;
}

// ---- the router -----------------------------------------------------------------------------------------------

export interface BanditInput {
  base: WorkRoute; request_id: number; project_id: string; req_type: string; pre_tier: string; module: string;
  /** Account that took the request (requests.claim_account); without one no lane is known and the rule route stands. */
  account: string; locked: boolean;
  /** The model router's task class (RT-1526): ledger rows of the same class weigh more. */
  task_class?: string;
}

/** The account name when it is one the hub knows; a request without one (or an unknown name) has no known lane. */
const accountOf = (name: string): AccountName | null => (name.startsWith('account-') && isAccountId(name.slice('account-'.length)) ? (name as AccountName) : null);

async function learningRows(env: Env, tier: string, now: number): Promise<LearnRow[]> {
  const { results } = await env.DB.prepare(
    `SELECT o.project_id, o.model, o.effort, o.outcome, o.cost_usd, o.rework, o.failed_rounds, o.accept_state, o.task_class,
            COALESCE(d.req_type, '') AS req_type, COALESCE(d.pre_tier, '') AS pre_tier, COALESCE(d.module, '') AS module
       FROM dispatch_outcomes o
       LEFT JOIN bandit_decisions d ON d.id = (SELECT MAX(x.id) FROM bandit_decisions x
                                                WHERE x.request_id = o.request_id AND x.model = o.model AND x.effort = o.effort AND x.decided_at <= o.granted_at)
      WHERE o.granted_at >= ?1 AND o.tier = ?2 AND o.outcome IN ('delivered', 'empty', 'returned') AND o.cost_usd > 0
        AND (o.outcome <> 'delivered' OR o.settled_at <= ?3)
      ORDER BY o.id DESC LIMIT ?4`,
  ).bind(new Date(now - LEARN_DAYS * 86_400_000).toISOString(), tier, new Date(now - REWORK_GRACE_MS).toISOString(), LEARN_ROWS).all<LearnRow>();
  return results;
}

async function recordDecision(env: Env, input: BanditInput, chosen: Arm, mode: BanditMode, scored: readonly ArmScore[], now: number): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO bandit_decisions (request_id, project_id, req_type, pre_tier, module, account, tier, rule_model, rule_effort, model, effort, mode, locked, scores, decided_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).bind(input.request_id, input.project_id, input.req_type, input.pre_tier, input.module, input.account, input.base.tier, input.base.model, input.base.effort,
    chosen.model, chosen.effort, mode, input.locked ? 1 : 0, JSON.stringify(scored.map((s) => ({ arm: armKey(s), estimate: Math.round(s.estimate * 100) / 100, n: Math.round(s.n * 10) / 10 }))),
    new Date(now).toISOString()).run();
}

/**
 * The route the bandit gives a granted request. Switched off: exactly `input.base`. Otherwise the decision is always
 * written (mode 'rule' when the bandit stands aside) and the route returned never leaves the floor or the account's lane.
 */
export async function banditRoute(env: Env, input: BanditInput, now: number, rng: Rng = Math.random): Promise<WorkRoute> {
  const settings = await banditSettings(env);
  if (!settings.enabled) return input.base;
  const { base } = input;
  const rule: Arm = { model: base.model, effort: base.effort };
  let scored: ArmScore[] = [];
  let chosen: Arm = rule;
  let mode: BanditMode = 'rule';
  try {
    await stampStarted(env, now);
    const account = accountOf(input.account);
    const arms = account ? armsFor(base, input.locked, modelsOf(env, account)) : [];
    if (arms.length > 0) {
      scored = scoreArms(arms, rule, input, await learningRows(env, base.tier, now), rng);
      const pick = chooseArm(scored, rule, settings.explore, rng);
      if (pick) {
        chosen = pick.arm;
        mode = pick.mode;
      }
    }
  } catch (error) {
    console.error(JSON.stringify({ event: 'bandit_route_failed', request_id: input.request_id, error: String(error) }));
    scored = [];
    chosen = rule;
    mode = 'rule';
  }
  try {
    await recordDecision(env, input, chosen, mode, scored, now);
  } catch (error) {
    console.error(JSON.stringify({ event: 'bandit_decision_unrecorded', request_id: input.request_id, error: String(error) }));
  }
  if (mode === 'rule') return base;
  return {
    ...base, model: chosen.model, effort: chosen.effort,
    lead_may_do: base.lead_may_do && (chosen.model === 'haiku' || chosen.model === 'sonnet'),
    reason: reasonOf(base, mode, input.locked, chosen, scored),
  };
}

// ---- report ---------------------------------------------------------------------------------------------------

export interface ModelCost {
  model: string; handovers: number; measured: number; first_accepted: number; cost_usd: number; cost_per_first_accepted_usd: number | null;
  unmeasured: number; pending: number;
}
interface ReportRow { model: string; outcome: Outcome; cost_usd: number; rework: number; failed_rounds: number; granted_at: string; settled_at: string }

/**
 * Pure: cost per first-accepted request by model for one period. Measured = decided (delivered past the rework grace, empty,
 * returned) with a measured cost; their cost (failures included) over their first-accepted count. A decided row with cost 0
 * is `unmeasured` (usage link not landed), never counted as free; open and parked rows and a fresh delivery are `pending`.
 */
export function costByModel(rows: readonly ReportRow[], now: number): ModelCost[] {
  const graceEnd = new Date(now - REWORK_GRACE_MS).toISOString();
  return [...new Set(rows.map((r) => r.model))].sort().map((model) => {
    const mine = rows.filter((r) => r.model === model);
    const decided = mine.filter((r) => (r.outcome === 'empty' || r.outcome === 'returned') || (r.outcome === 'delivered' && r.settled_at <= graceEnd));
    const measured = decided.filter((r) => r.cost_usd > 0);
    const accepted = measured.filter(isFirstAccepted).length;
    const cost = measured.reduce((s, r) => s + r.cost_usd, 0);
    return {
      model, handovers: mine.length, measured: measured.length, first_accepted: accepted, cost_usd: Math.round(cost * 100) / 100,
      cost_per_first_accepted_usd: accepted > 0 ? Math.round((cost / accepted) * 100) / 100 : null,
      unmeasured: decided.length - measured.length, pending: mine.length - decided.length,
    };
  });
}

/**
 * Cost per first-accepted request by model over the last `days` (default 30, at most 90): `before` = hand-overs granted before the
 * bandit's start (bandit.started_at); `after` = only hand-overs the bandit itself chose (its latest decision for the request, made
 * at the grant, has mode thompson or explore), so rule-route, locked or bandit-off periods do not dilute it. Settles the ledger first (refreshOutcomes writes), then reads.
 */
export async function banditReport(env: Env, args: { days?: number } = {}, now = Date.now()) {
  const days = Math.min(90, Math.max(1, Math.floor(Number(args.days) || 30)));
  await refreshOutcomes(env, now);
  const settings = await banditSettings(env);
  const { results } = await env.DB.prepare(
    `SELECT o.model, o.outcome, o.cost_usd, o.rework, o.failed_rounds, o.granted_at, o.settled_at,
       COALESCE((SELECT d.mode FROM bandit_decisions d WHERE d.request_id = o.request_id
                   AND d.decided_at >= strftime('%Y-%m-%dT%H:%M:%fZ', o.granted_at, '-5 minutes')
                   AND d.decided_at <= strftime('%Y-%m-%dT%H:%M:%fZ', o.granted_at, '+5 minutes') ORDER BY d.id DESC LIMIT 1), '') AS decision_mode
     FROM dispatch_outcomes o WHERE o.granted_at >= ? ORDER BY o.id`,
  ).bind(new Date(now - days * 86_400_000).toISOString()).all<ReportRow & { decision_mode: string }>();
  const since = settings.started_at;
  const before = since ? results.filter((r) => r.granted_at < since) : results;
  const after = since ? results.filter((r) => r.granted_at >= since && (r.decision_mode === 'thompson' || r.decision_mode === 'explore')) : [];
  const { results: decisions } = await env.DB.prepare(
    `SELECT mode, COUNT(*) AS n FROM bandit_decisions WHERE decided_at >= ? GROUP BY mode ORDER BY mode`,
  ).bind(new Date(now - days * 86_400_000).toISOString()).all<{ mode: string; n: number }>();
  return {
    days, enabled: settings.enabled, explore: settings.explore, bandit_started_at: since || null,
    before: costByModel(before, now), after: costByModel(after, now), decisions_by_mode: decisions,
    note: 'after = only hand-overs the bandit chose (mode thompson/explore); rule-route and locked hand-overs are left out. cost per first-accepted request = measured list cost of decided hand-overs (failures included) over those delivered with no failed review round and no reopen; ' +
      'unmeasured = decided but the usage link has not landed (cost 0), left out of both sides; pending = still open, parked, or delivered less than 6 h ago.',
  };
}
