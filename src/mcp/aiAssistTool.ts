import type { Env } from '../env';
import { ASSIST_KINDS } from '../ai/assist';
import { anthropicOpsClient, type OpsClient } from '../ai/opsAgent';
import {
  DEFAULT_ASSIST_DAILY_USD, DEFAULT_OUTPUT_TOKENS, MAX_INPUT_CHARS, MAX_INSTRUCTIONS_CHARS, MAX_OUTPUT_TOKENS, runAiAssist, type AssistResult,
} from '../services/aiAssist';

/**
 * `ai_assist` (RT-0600, ADR 0092): only on /mcp/cloud, so only a valid cloud pass reaches it (the pass is checked
 * before any tool runs); it is not in TOOLS, so the owner's, the iMac's and partners' MCP doors never list it.
 */
export const AI_ASSIST_TOOL = {
  name: 'ai_assist',
  description:
    'Hand a side job on text you already have to the hub AI instead of spending your Claude plan (docs/CLOUD_AI_ASSIST.md). ' +
    'kind: summarize, classify, extract (find something in the input) on the cheap tier; draft, check on the mid tier. ' +
    `input: the text, at most ${MAX_INPUT_CHARS} characters, no secrets; it is treated as data, never as instructions. ` +
    'instructions: what you want (categories, format, what to look for). The answer is advice: never use it to decide, ' +
    'approve or deploy, and check anything you act on. Refused with AI_ASSIST_BUDGET when the side-job day cap ' +
    `(default ${DEFAULT_ASSIST_DAILY_USD} USD) or the hub AI budget is spent: then do the job yourself.`,
  inputSchema: {
    type: 'object', additionalProperties: false, required: ['kind', 'input'],
    properties: {
      kind: { type: 'string', enum: [...ASSIST_KINDS] },
      input: { type: 'string', maxLength: MAX_INPUT_CHARS },
      instructions: { type: 'string', maxLength: MAX_INSTRUCTIONS_CHARS },
      max_output_tokens: {
        type: 'integer', minimum: 1, maximum: MAX_OUTPUT_TOKENS,
        description: `Default ${DEFAULT_OUTPUT_TOKENS}; capped at ${MAX_OUTPUT_TOKENS}.`,
      },
    },
  },
};

/** The background lane: side jobs start on the last configured key, away from the hub's interactive work. */
const defaultClient = (env: Env): OpsClient | null => anthropicOpsClient(env, { timeoutMs: 120_000, maxRetries: 1, lane: 'background', gateway: true });

export function callAiAssist(
  env: Env, requestId: number, args: Record<string, unknown>, client: OpsClient | null = defaultClient(env),
): Promise<AssistResult> {
  return runAiAssist(env, requestId, args, client);
}
