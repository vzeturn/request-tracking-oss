import { AppError, invalid, type Env } from '../env';
import { requestCode } from '../shared';
import { ASSIST_JOBS, ASSIST_KINDS, assistPrompt, isAssistKind, type AssistKind } from '../ai/assist';
import { route, type Tier } from '../ai/models';
import type { OpsClient } from '../ai/opsAgent';
import { usageOf } from '../ai/usage';
import { budgetOff, dailyBudget, dayStart, recordUsage } from './aiusage';

/**
 * Cloud side jobs on the hub AI (RT-0600, ADR 0092): checks a job, holds it to its own daily cap and the hub-wide
 * caps, calls the model and records the cost as usage kind 'assist'. The pass check happens before this (mcp/cloud.ts).
 */

/** Largest input accepted, in characters (about 15-20k tokens). */
export const MAX_INPUT_CHARS = 60_000;
/** Largest instructions text, in characters. */
export const MAX_INSTRUCTIONS_CHARS = 2_000;
/** Output tokens when the session names none, and the hard ceiling on what it may ask for. */
export const DEFAULT_OUTPUT_TOKENS = 2_000;
export const MAX_OUTPUT_TOKENS = 8_000;
/** USD per Vietnam day for all assist jobs together, unless AI_ASSIST_DAILY_USD says otherwise. */
export const DEFAULT_ASSIST_DAILY_USD = 3;

export const assistDailyCap = (env: Env): number => {
  const raw = env.AI_ASSIST_DAILY_USD?.trim();
  // "0" switches the tool off (every call refused); unset or not a number keeps the default.
  return raw && Number.isFinite(Number(raw)) && Number(raw) >= 0 ? Number(raw) : DEFAULT_ASSIST_DAILY_USD;
};

const DO_IT_YOURSELF = 'Phiên tự làm việc này bằng mô hình của mình.';

/** The tool's refusals: 400 for a bad job, 429 for a spent cap, 503 when the hub has no AI key. */
const overCap = (message: string) => new AppError(429, 'AI_ASSIST_BUDGET', `${message} ${DO_IT_YOURSELF}`);

export interface AssistJob { kind: AssistKind; input: string; instructions: string; maxOutputTokens: number }

/** Validates the tool arguments; throws INVALID (400) with a clear message. */
export function parseAssistJob(args: Record<string, unknown>): AssistJob {
  if (!isAssistKind(args.kind)) throw invalid(`kind must be one of ${ASSIST_KINDS.join(', ')}.`);
  if (typeof args.input !== 'string' || !args.input.trim()) throw invalid('input must be non-empty text.');
  if (args.input.length > MAX_INPUT_CHARS) {
    throw invalid(`input is ${args.input.length} characters; the limit is ${MAX_INPUT_CHARS}. Split it or do the job yourself.`);
  }
  const instructions = args.instructions === undefined ? '' : args.instructions;
  if (typeof instructions !== 'string') throw invalid('instructions must be text.');
  if (instructions.length > MAX_INSTRUCTIONS_CHARS) throw invalid(`instructions are limited to ${MAX_INSTRUCTIONS_CHARS} characters.`);
  const asked = args.max_output_tokens === undefined ? DEFAULT_OUTPUT_TOKENS : Number(args.max_output_tokens);
  if (!Number.isInteger(asked) || asked < 1) throw invalid('max_output_tokens must be a positive integer.');
  return { kind: args.kind, input: args.input, instructions: instructions.trim(), maxOutputTokens: Math.min(asked, MAX_OUTPUT_TOKENS) };
}

/** What assist jobs spent since the start of the Vietnam day containing `now`. */
export async function assistSpentToday(env: Env, now: number): Promise<number> {
  const row = await env.DB.prepare("SELECT COALESCE(SUM(cost_usd), 0) AS usd FROM ai_usage WHERE kind = 'assist' AND created_at >= ?")
    .bind(dayStart(now)).first<{ usd: number }>();
  return row?.usd ?? 0;
}

/**
 * Refuses (429) when the assist day cap is spent, or when the hub-wide day, week or month has no room for optional
 * work (OPTIONAL_RESERVE stays for essential work). The assist cap holds even with AI_BUDGET_OFF. The check is
 * before the call, so the last call of a day may pass the cap by its own cost.
 */
export async function assertAssistBudget(env: Env, now: number): Promise<{ spent: number; cap: number }> {
  const cap = assistDailyCap(env);
  const spent = await assistSpentToday(env, now);
  if (spent >= cap) {
    throw overCap(`Hub AI đã dùng hết hạn mức việc phụ hôm nay (${spent.toFixed(2)}/${cap.toFixed(2)} USD, theo ngày giờ Việt Nam).`);
  }
  if (!budgetOff(env)) {
    const hub = await dailyBudget(env, 'assist', now);
    if (!hub.ok) {
      throw overCap(`Ngân sách AI chung của hub (${hub.window}) không còn chỗ cho việc phụ (${hub.spent.toFixed(2)}/${hub.limit.toFixed(2)} USD).`);
    }
  }
  return { spent, cap };
}

export interface AssistResult {
  kind: AssistKind;
  tier: Tier;
  model: string;
  /** The model's answer; empty when it refused. */
  text: string;
  /** 'end_turn'; 'max_tokens' = the answer was cut at max_output_tokens; 'refusal' = the model declined. */
  stop: string;
  cost_usd: number;
  /** Assist spend today including this call, and the day's cap. */
  spent_today_usd: number;
  cap_usd: number;
}

/** Runs one job for the request whose pass made the call. `client` null = the hub has no API key. */
export async function runAiAssist(
  env: Env, requestId: number, args: Record<string, unknown>, client: OpsClient | null, now = Date.now(),
): Promise<AssistResult> {
  const job = parseAssistJob(args);
  if (!client) throw new AppError(503, 'AI_OFF', `The hub has no AI key configured. ${DO_IT_YOURSELF}`);
  const budget = await assertAssistBudget(env, now);
  const jobRoute = route(env, ASSIST_JOBS[job.kind]);
  const { system, prompt } = assistPrompt(job.kind, job.input, job.instructions);
  const response = await client.beta.messages.create({
    model: jobRoute.model, max_tokens: job.maxOutputTokens, system, messages: [{ role: 'user', content: prompt }],
  });
  const usage = usageOf(jobRoute.model, response.usage);
  await recordUsage(env, 'assist', usage, jobRoute);
  const stop = response.stop_reason ?? 'unknown';
  // A refusal carries no answer, whatever text came with it.
  const text = stop === 'refusal' ? '' : response.content.filter((b) => b.type === 'text' && typeof b.text === 'string').map((b) => String(b.text)).join('\n');
  console.info(JSON.stringify({
    event: 'ai_assist', request: requestCode(requestId), kind: job.kind, tier: jobRoute.tier, model: jobRoute.model,
    input_chars: job.input.length, stop, cost: usage.costUsd,
  }));
  return {
    kind: job.kind, tier: jobRoute.tier, model: jobRoute.model, text, stop, cost_usd: usage.costUsd,
    spent_today_usd: budget.spent + usage.costUsd, cap_usd: budget.cap,
  };
}
