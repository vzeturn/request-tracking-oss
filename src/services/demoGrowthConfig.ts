import { forbidden, invalid, type Env } from '../env';
import { autonomyPause } from './autonomyPause';
import type { Ctx } from './context';
import { getSetting, setSetting } from './settings';

/**
 * Runtime knobs of the demo growth loop (RT-1407, ADR 0152): crawl -> weekly rubric score -> auto-filed upgrade requests.
 * One JSON setting `demo_growth`; every field has a default and a hard range, so nothing is hardcoded and nothing can be set
 * outside the ADR 0140 bounds (one auto-filed request per project per week, at most 8 open). An unreadable value pauses the
 * loop (it must not resume by accident) and says why. The autonomy pause stops every part.
 */

export const CONFIG_KEY = 'demo_growth';
export type GrowthPart = 'crawl' | 'scoring' | 'filing';

export interface DemoGrowthConfig {
  /** Stops crawl, scoring and filing. */
  paused: boolean;
  crawl_paused: boolean;
  scoring_paused: boolean;
  filing_paused: boolean;
  /** Auto-filed upgrade requests per project per ISO week; 0 turns filing off. ADR 0140: at most 1. */
  rts_per_project_week: number;
  /** Auto-filed upgrade requests open at once across projects (ADR 0140: at most 8). */
  max_open: number;
  /** A project scoring under this files an upgrade for its weakest dimension. */
  file_below: number;
  /** A dimension under this share of its points counts as weak enough to file (0.5-0.95). */
  weak_share: number;
  /** USD cap of the model calls of one weekly scoring run; 0 = no model call (rules only). */
  model_weekly_usd: number;
  /** Days before an industry benchmark reference is due for review. */
  benchmark_review_days: number;
  /** Minutes a crawl must stay quiet (no page recorded) before the weekly scoring reads it as complete. */
  score_after_minutes: number;
  /** AI-growth metrics: a bug repeats an earlier closed bug of the same project filed within this many days... */
  recurring_days: number;
  /** ...when the word overlap of their titles is at least this (0.5-1). */
  recurring_similarity: number;
}

export const DEFAULTS: DemoGrowthConfig = {
  paused: false, crawl_paused: false, scoring_paused: false, filing_paused: false,
  rts_per_project_week: 1, max_open: 8, file_below: 85, weak_share: 0.75, model_weekly_usd: 0.3, benchmark_review_days: 90,
  score_after_minutes: 30, recurring_days: 90, recurring_similarity: 0.6,
};

const RANGES: Record<string, { min: number; max: number; integer: boolean }> = {
  rts_per_project_week: { min: 0, max: 1, integer: true },
  max_open: { min: 0, max: 8, integer: true },
  file_below: { min: 50, max: 100, integer: true },
  weak_share: { min: 0.5, max: 0.95, integer: false },
  model_weekly_usd: { min: 0, max: 5, integer: false },
  benchmark_review_days: { min: 30, max: 365, integer: true },
  score_after_minutes: { min: 10, max: 720, integer: true },
  recurring_days: { min: 14, max: 365, integer: true },
  recurring_similarity: { min: 0.5, max: 1, integer: false },
};
const FLAGS = ['paused', 'crawl_paused', 'scoring_paused', 'filing_paused'] as const;

function checkField(name: string, value: unknown): void {
  if ((FLAGS as readonly string[]).includes(name)) {
    if (typeof value !== 'boolean') throw invalid(`${name} must be true or false.`);
    return;
  }
  const range = RANGES[name];
  if (!range) throw invalid(`${name} is not a demo_growth field (${[...FLAGS, ...Object.keys(RANGES)].join(', ')}).`);
  if (typeof value !== 'number' || !Number.isFinite(value) || value < range.min || value > range.max || (range.integer && !Number.isInteger(value))) {
    throw invalid(`${name} must be ${range.integer ? 'an integer' : 'a number'} from ${range.min} to ${range.max}.`);
  }
}

export interface ConfigRead { config: DemoGrowthConfig; unreadable: string | null }

/** The stored knobs over the defaults; a field out of range falls back to its default (and is logged). */
export async function readGrowthConfig(env: Env): Promise<ConfigRead> {
  const raw = await getSetting(env, CONFIG_KEY);
  if (!raw) return { config: { ...DEFAULTS }, unreadable: null };
  let stored: Record<string, unknown>;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object');
    stored = parsed as Record<string, unknown>;
  } catch (error) {
    console.error(JSON.stringify({ event: 'demo_growth_config_unreadable', error: String(error) }));
    return { config: { ...DEFAULTS, paused: true }, unreadable: `setting ${CONFIG_KEY} is unreadable (${String(error)}); the loop is paused until it is set again.` };
  }
  const config: DemoGrowthConfig = { ...DEFAULTS };
  for (const [name, value] of Object.entries(stored)) {
    try {
      checkField(name, value);
      (config as unknown as Record<string, unknown>)[name] = value;
    } catch (error) {
      console.warn(JSON.stringify({ event: 'demo_growth_config_field_ignored', field: name, error: String(error instanceof Error ? error.message : error) }));
    }
  }
  return { config, unreadable: null };
}

/** Whether one part of the loop is paused, and why (the first reason that applies). */
export async function growthPause(env: Env, part: GrowthPart, read?: ConfigRead): Promise<{ paused: boolean; reason: string }> {
  const { config, unreadable } = read ?? (await readGrowthConfig(env));
  if (unreadable) return { paused: true, reason: unreadable };
  if (config.paused) return { paused: true, reason: `${CONFIG_KEY}.paused` };
  if (config[`${part}_paused`]) return { paused: true, reason: `${CONFIG_KEY}.${part}_paused` };
  const autonomy = await autonomyPause(env);
  if (autonomy.paused) return { paused: true, reason: `autonomy pause: ${autonomy.reason || 'on'}` };
  return { paused: false, reason: '' };
}

export async function getGrowthConfig(ctx: Ctx) {
  if (ctx.actor.kind === 'partner' || ctx.actor.kind === 'viewer') throw forbidden();
  const read = await readGrowthConfig(ctx.env);
  const parts: Record<GrowthPart, { paused: boolean; reason: string }> = {
    crawl: await growthPause(ctx.env, 'crawl', read), scoring: await growthPause(ctx.env, 'scoring', read), filing: await growthPause(ctx.env, 'filing', read),
  };
  return { config: read.config, defaults: DEFAULTS, ranges: RANGES, unreadable: read.unreadable, parts };
}

/** Change some knobs (owner or agent); fields left out keep their value, null puts a field back to its default. */
export async function setGrowthConfig(ctx: Ctx, input: Record<string, unknown>) {
  if (ctx.actor.kind !== 'owner' && ctx.actor.kind !== 'agent') throw forbidden();
  const changes = input.config;
  if (changes === null || typeof changes !== 'object' || Array.isArray(changes) || Object.keys(changes).length === 0) throw invalid('config must name at least one field.');
  const read = await readGrowthConfig(ctx.env);
  const next: Record<string, unknown> = read.unreadable ? { ...DEFAULTS } : { ...read.config };
  for (const [name, value] of Object.entries(changes as Record<string, unknown>)) {
    if (value === null) {
      checkField(name, (DEFAULTS as unknown as Record<string, unknown>)[name]);
      next[name] = (DEFAULTS as unknown as Record<string, unknown>)[name];
    } else {
      checkField(name, value);
      next[name] = value;
    }
  }
  const at = new Date().toISOString();
  await setSetting(ctx.env, CONFIG_KEY, JSON.stringify(next), at);
  console.info(JSON.stringify({ event: 'demo_growth_config_set', by: ctx.actor.id, fields: Object.keys(changes as object) }));
  return getGrowthConfig(ctx);
}
