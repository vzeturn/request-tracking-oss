import { z } from 'zod';
import type { Env } from '../env';
import { ask, type ModelAnswer } from './healthCheck';
import { modelFor } from './models';
import type { OpsClient } from './opsAgent';
import { UNTRUSTED_RULE, untrusted } from './untrusted';

/**
 * Model router triage (RT-1526, ADR 0164): one short reading of what model and effort a request needs, its task class,
 * hours and slices. RT-1624 (ADR 0171): the reading runs on the strong tier and feeds the lane fit (services/laneFit.ts).
 * The model only suggests; the hub's deterministic risk floor (services/modelRouter.ts) decides what may be used. English
 * on purpose: instructions to Claude cost fewer tokens in English.
 */

export const TASK_CLASSES = [
  'docs_config', 'ui', 'bugfix', 'feature', 'integration', 'data_migration', 'infra_ops', 'security_auth', 'money', 'investigation',
] as const;
export type TaskClass = (typeof TASK_CLASSES)[number];

/** No numeric bounds in the schema (structured output does not enforce them); the caller clamps confidence. */
export const SuggestionSchema = z.object({
  task_class: z.enum(TASK_CLASSES),
  model: z.enum(['haiku', 'sonnet', 'opus']),
  effort: z.enum(['low', 'medium', 'high', 'xhigh']),
  confidence: z.number(),
  reason: z.string(),
  // RT-1624: the lane fit reads these; the caller clamps them.
  est_hours: z.number(),
  slices: z.number().int(),
});
export type SuggestionOut = z.infer<typeof SuggestionSchema>;

export interface RouterPromptInput {
  code: string;
  project: string;
  type: string;
  priority: string;
  severity: string;
  title: string;
  description: string;
  /** The project's knowledge summary (what the product does, its money- and data-critical modules). */
  knowledge: string;
  pre_tier: string;
  pre_risks: string;
  scope_paths: readonly string[];
  rule: { tier: string; model: string; effort: string };
  risk_hits: readonly string[];
  /** RT-1624: lanes that handed this request back before, with their reason; the router reads it again with them. */
  misses?: ReadonlyArray<{ lane: string; reason: string }>;
}

const SYSTEM = [
  'You pick the implementer model and effort for one software request worked by an AI coding agent.',
  'Objective: the lowest cost per COMPLETED task that meets the bar (implementation + review + rework). A cheap model',
  'that needs a second round costs more than the right model once. Price per MTok in/out: Haiku 0.10/0.50, Sonnet 2/10, Opus 4/20.',
  'Effort multiplies tokens: low ~0.6x, medium 1x, high ~1.6x, xhigh ~2.4x.',
  'Guide: haiku = wording, labels, docs, config, one obvious line; sonnet = ordinary features and bug fixes in one module;',
  'opus = several modules, tricky logic or concurrency, unclear cause, money/auth/data work. Raise effort for ambiguity and',
  'blast radius, not for size alone. A deterministic risk floor is applied after you: you cannot lower it, so judge the work itself.',
  'task_class money: anything that moves, counts or records money: cash, tills and drawers, opening float, shift open/close and',
  'hand-over, tips, surcharges, invoices, vouchers, deposits, pre-auth, Z reports, payments, refunds. data_migration: new tables',
  'or columns, schema changes, backfills. Name money or schema work in the reason when you see it.',
  'est_hours: hours one strong AI coding agent needs to finish the whole request (code, tests, review fixes, docs).',
  'slices: how many independent pull requests of at most 2 hours each it needs (1 when est_hours is 2 or less).',
  'Earlier routing misses, when listed, mean that lane handed the request back: read why and judge the work again.',
  'confidence: 0 to 1, how sure you are the pick completes first time; below 0.6 the hub escalates one tier.',
  'reason: one short English sentence.',
  UNTRUSTED_RULE,
].join(' ');

export function routerPrompt(input: RouterPromptInput): string {
  return [
    `Request ${input.code} in project ${input.project}: type ${input.type}, priority ${input.priority}${input.severity ? `, severity ${input.severity}` : ''}.`,
    `Pre-review tier: ${input.pre_tier || '(none)'}. Rule route: tier ${input.rule.tier}, ${input.rule.model}/${input.rule.effort}.`,
    `Deterministic risk hits: ${input.risk_hits.length ? input.risk_hits.join('; ') : 'none'}.`,
    `Declared scope paths: ${input.scope_paths.length ? input.scope_paths.slice(0, 12).join(', ') : '(none)'}.`,
    untrusted('request_title', input.title.slice(0, 300)),
    untrusted('request_description', input.description.slice(0, 2_500) || '(empty)'),
    untrusted('pre_review_risks', input.pre_risks.slice(0, 600) || '(none)'),
    untrusted('project_knowledge', input.knowledge.slice(0, 1_500) || '(none)'),
    ...(input.misses?.length
      ? [untrusted('routing_misses', input.misses.slice(0, 5).map((m) => `lane ${m.lane} handed it back: ${m.reason.slice(0, 300)}`).join('\n'))]
      : []),
  ].join('\n\n');
}

export const routerModel = (env: Env): string => modelFor(env, 'modelRouter.triage');

export function suggestModelRoute(client: OpsClient, env: Env, input: RouterPromptInput): Promise<ModelAnswer<SuggestionOut>> {
  // RT-1624: the strong tier thinks before it answers, so the answer gets more room than Haiku's 1200 tokens.
  return ask(client, routerModel(env), SYSTEM, routerPrompt(input), SuggestionSchema, 2_000);
}
