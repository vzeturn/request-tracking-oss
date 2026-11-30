import type { Env } from '../env';

/**
 * Model routing by difficulty (ADR 0064): one table says which tier each AI job runs on, one table which model each
 * tier is. Every existing *_MODEL variable keeps its meaning: when set it wins for the jobs of its feature.
 *
 * Tiers: 'cheap' for one-step classification and look-ups, 'strong' for multi-step reasoning, 'top' for the hard
 * second reading of a complex request. A job only reaches a tier above 'cheap' through a hard signal (see
 * `isHardRequest`) or because the job itself is multi-step; and only while the hub-wide budget allows (ADR 0035,
 * `routeModel` in services/aiusage.ts falls back to the cheap tier otherwise).
 */

export const TIERS = ['cheap', 'strong', 'top'] as const;
export type Tier = (typeof TIERS)[number];

export const TIER_MODELS: Record<Tier, string> = {
  cheap: 'claude-haiku-5-5',
  strong: 'claude-sonnet-5-5',
  top: 'claude-opus-5-5',
};

export const JOB_KINDS = [
  'intake', 'customerEnrich', 'acceptCheck.simple', 'acceptCheck.complex', 'triager.simple', 'triager.incident',
  'splitter', 'opsAgent.lookup', 'opsAgent.change', 'opsAgent.investigate', 'healthCheck.triage',
  'healthCheck.escalate', 'selfImprove', 'signals.judge', 'lessons', 'evals.injection', 'assist.light', 'assist.draft', 'weeklyReport',
  'goals.plan', 'hubCode', 'modelRouter.triage', 'hubCode.review',
] as const;
export type JobKind = (typeof JOB_KINDS)[number];

/** The routing table. Change a tier here, never in the modules that call the model. */
export const JOB_TIERS: Record<JobKind, Tier> = {
  // Matches intake.ts's own default until it reads modelFor(env, 'intake').
  intake: 'strong',
  customerEnrich: 'cheap',
  'acceptCheck.simple': 'cheap',
  'acceptCheck.complex': 'strong',
  'triager.simple': 'cheap',
  'triager.incident': 'top',
  // Splitting one document into well-formed requests is judgement work (ADR 0021).
  splitter: 'strong',
  'opsAgent.lookup': 'cheap',
  'opsAgent.change': 'strong',
  'opsAgent.investigate': 'strong',
  'healthCheck.triage': 'cheap',
  'healthCheck.escalate': 'strong',
  selfImprove: 'strong',
  // RT-0484: reading the projects' console signals is sorting, not diagnosis; the incident's session diagnoses.
  'signals.judge': 'cheap',
  // RT-0507: one short structured lesson per rework event.
  lessons: 'cheap',
  // RT-0515: the weekly prompt-injection suite runs on the cheapest tier, the one most easily steered.
  'evals.injection': 'cheap',
  // RT-0600: side jobs a cloud session hands to the hub (ai_assist). Summarise, classify and look-up are one-step
  // reading; drafting and checking need the mid tier.
  'assist.light': 'cheap',
  'assist.draft': 'strong',
  // RT-0524: the weekly report's narrative; every number comes from code.
  weeklyReport: 'cheap',
  // RT-0520: the weekly goal planner reads a metric and project knowledge and proposes at most 3 requests.
  'goals.plan': 'strong',
  // RT-1523: the hub's own edits of a simple request's docs on the code runner; a session reviews the pull request.
  // RT-1624: the hub's own code jobs run on the top model; most hand-offs were reasoning stops, not budget.
  hubCode: 'top',
  // RT-1624: the independent review of a risky hub code job (money, migration, integration) before its merge.
  'hubCode.review': 'top',
  // RT-1526: one short structured reading of the model and effort a request needs; the risk floor is code, not this call.
  // RT-1624: strong tier (Sonnet): Haiku called cash and shift work 'feature', so the hub took work it could not finish.
  'modelRouter.triage': 'strong',
};

type EnvKey = keyof Env;
/** The existing variable that overrides a job's model; unchanged meaning (src/env.ts). A job without one runs on its tier. */
const OVERRIDES: Partial<Record<JobKind, EnvKey>> = {
  intake: 'INTAKE_MODEL',
  customerEnrich: 'CUSTOMER_MODEL',
  // RT-0394: ACCEPT_MODEL names the model a check escalates to; the cheap first round has its own variable.
  'acceptCheck.simple': 'ACCEPT_CHEAP_MODEL',
  'acceptCheck.complex': 'ACCEPT_MODEL',
  'triager.simple': 'TRIAGE_MODEL',
  'triager.incident': 'TRIAGE_ESCALATE_MODEL',
  splitter: 'INTAKE_MODEL',
  'opsAgent.lookup': 'OPS_MODEL',
  'opsAgent.change': 'OPS_MODEL',
  'opsAgent.investigate': 'OPS_MODEL',
  'healthCheck.triage': 'HEALTH_MODEL',
  'healthCheck.escalate': 'HEALTH_ESCALATE_MODEL',
  selfImprove: 'IMPROVE_MODEL',
  'signals.judge': 'HEALTH_MODEL',
  lessons: 'HEALTH_MODEL',
  'evals.injection': 'HEALTH_MODEL',
  weeklyReport: 'HEALTH_MODEL',
  'goals.plan': 'GOAL_MODEL',
};

/** The model a job runs on: its feature's variable when set, otherwise its tier's model. */
export function modelFor(env: Env, kind: JobKind): string {
  const key = OVERRIDES[kind];
  const override = key ? env[key] : undefined;
  return (typeof override === 'string' ? override.trim() : '') || TIER_MODELS[JOB_TIERS[kind]];
}

/** What a routing decision says; `recordUsage` logs it with the cost. */
export interface JobRoute {
  kind: JobKind;
  tier: Tier;
  model: string;
  /** True when the budget pushed the job down to the cheap tier. */
  downgraded: boolean;
}

/** The routing record of a job that ran on `model` without a budget decision, for `recordUsage`. */
export const jobRoute = (kind: JobKind, model: string): JobRoute => ({ kind, tier: JOB_TIERS[kind], model, downgraded: false });

/**
 * Routes a job. `budgetOk: false` (the hub-wide day, week or month would be exceeded) sends a job above the cheap tier
 * to the cheap model instead and logs `model_downgraded_budget`; budgets are never raised to fit a stronger tier.
 */
export function route(env: Env, kind: JobKind, budgetOk = true): JobRoute {
  const tier = JOB_TIERS[kind];
  const model = modelFor(env, kind);
  if (budgetOk || tier === 'cheap' || model === TIER_MODELS.cheap) return { kind, tier, model, downgraded: false };
  console.info(JSON.stringify({ event: 'model_downgraded_budget', kind, from: model, to: TIER_MODELS.cheap }));
  return { kind, tier: 'cheap', model: TIER_MODELS.cheap, downgraded: true };
}

/** The signals that make a request hard, all already on the request or its pre-review. */
export interface HardSignals {
  priority?: string | null;
  type?: string | null;
  severity?: string | null;
  /** The pre-review's tier ('simple' | 'standard' | 'hard'). */
  tier?: string | null;
  /** The pre-review's compliance reading ('ok' | 'concern' | 'violation'). */
  compliance?: string | null;
  /** The request has an investigation on record (report_findings). */
  investigation?: boolean;
}

/**
 * A request is hard when any of: priority urgent; a bug or incident with severity critical or blocker; the pre-review
 * judged it 'hard' (money, sign-in, data, integrations, several systems — the triager's own hard tier) or found a
 * compliance doubt; or it is under investigation. Everything else is routine.
 */
export function isHardRequest(s: HardSignals): boolean {
  if (s.priority === 'urgent') return true;
  if ((s.type === 'bug' || s.type === 'incident') && (s.severity === 'critical' || s.severity === 'blocker')) return true;
  if (s.tier === 'hard') return true;
  if (s.compliance && s.compliance !== 'ok') return true;
  return Boolean(s.investigation);
}
