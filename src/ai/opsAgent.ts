import { anthropicClient, type ClientOptions } from './client';
import type { MessageCreateParamsNonStreaming as BetaMessageCreateParamsNonStreaming } from '@anthropic-ai/sdk/resources/beta/messages/messages';
import { z } from 'zod';
import type { Env } from '../env';
import { classifyTool, type ToolPolicy } from '../services/opsChannel';
import { viaBinding, type OpsTransport } from '../services/opsTransport';
import { runHubOpsModel, type LocalTool } from './opsAgentLoop';
import type { JobKind } from './models';
import { outputSchema } from './outputSchema';
import { SKILLS, type SkillName } from './skills';
import { DEAREST, PRICES, usageOf, type RawUsage, type UsageRecord } from './usage';

/**
 * The hub's ops agent (ADR 0027) asks Claude to settle a request through the project's admin console, reached as a
 * remote MCP server by the Messages API itself. Only the tools the project declared readable or writable are
 * enabled; everything else, blocked tools included, stays off.
 */

export const OPS_BETA = 'mcp-client-2025-11-20';

/**
 * What kind of job a request is for the ops agent (RT-0376): a one-step look-up, a change through the console, or a
 * multi-step investigation. Chosen from the request and its pre-review by `opsJobOf` in services/opsAgent.ts.
 */
export const OPS_JOBS = ['lookup', 'change', 'investigate'] as const;
export type OpsJob = (typeof OPS_JOBS)[number];

/** Caps of one run: API calls (server-side tool loops resume with pause_turn) and USD, checked between calls. */
export interface OpsLimits { calls: number; usd: number }

/** Raised in RT-0416 (owner: optimise cost, do not block): room to finish a job, still a fuse against a runaway loop. */
export const OPS_LIMITS: Record<OpsJob, OpsLimits> = {
  lookup: { calls: 8, usd: 1 },
  change: { calls: 16, usd: 3 },
  investigate: { calls: 32, usd: 5 },
};

/** Ten times the pre-RT-0416 caps while the owner pushes autonomy through November 2026 (RT-0416). */
export const OPS_BOOST_LIMITS: Record<OpsJob, OpsLimits> = {
  lookup: { calls: 40, usd: 5 },
  change: { calls: 80, usd: 10 },
  investigate: { calls: 160, usd: 15 },
};

/** The boost ends at 2026-12-01 00:00 Vietnam time; OPS_LIMITS apply from then on. */
export const OPS_BOOST_UNTIL = Date.parse('2026-12-01T00:00:00.000+07:00');

/** Caps of one job at a moment: boosted until OPS_BOOST_UNTIL, the standing OPS_LIMITS after. */
export function opsLimitsAt(job: OpsJob, now: number): OpsLimits {
  return now < OPS_BOOST_UNTIL ? OPS_BOOST_LIMITS[job] : OPS_LIMITS[job];
}

/** The hub skills (.claude/skills) the agent is given for each job: how to read the runbook, investigate, verify. */
export const OPS_SKILLS: Record<OpsJob, readonly SkillName[]> = {
  lookup: ['project-runbook'],
  change: ['project-runbook', 'delivery-verification'],
  investigate: ['incident-investigation', 'project-runbook', 'delivery-verification'],
};

/** The skill text appended to the agent's instructions for a job. */
export function skillsText(job: OpsJob): string {
  return OPS_SKILLS[job].map((name) => `## Kỹ năng: ${name}\n${SKILLS[name].description}\n\n${SKILLS[name].body}`).join('\n\n');
}

export const opsJobKind = (job: OpsJob): JobKind => `opsAgent.${job}`;

const SERVER = 'project_admin';

export const OpsOutcomeSchema = z.object({
  outcome: z.enum(['done', 'needs_code', 'needs_owner']).describe('done: đã kiểm tra/xử lý xong qua bảng quản trị; needs_code: cần sửa mã; needs_owner: cần chủ dự án quyết định hoặc thao tác bị cấm.'),
  answer: z.string().describe('Trả lời người gửi bằng tiếng Việt đơn giản: kết quả, điều đã làm. Không tên ứng dụng, không đường dẫn nội bộ, không khoá hay mật khẩu.'),
  verification: z.string().describe('Đã kiểm tra những gì và thấy gì, mỗi ý một dòng; có tiêu chí nghiệm thu thì mỗi tiêu chí một dòng mở đầu bằng số của nó ("1. …").'),
  actions: z.array(z.string()).describe('Các thao tác ghi đã làm, mỗi thao tác kèm lý do; rỗng nếu chỉ đọc.'),
  owner_question: z.string().describe('Khi needs_owner: câu hỏi cụ thể cho chủ dự án; rỗng trong trường hợp khác.'),
  owner_options: z.array(z.string()).describe('Khi needs_owner: 2-4 phương án ngắn (tối đa 80 ký tự) để chủ dự án chọn một chạm; rỗng trong trường hợp khác.'),
  missing_tools: z.array(z.string()).describe('Công cụ bảng quản trị bạn cần mà chưa được bật hoặc chưa có (tên + việc cần làm), để chủ dự án bổ sung; rỗng nếu đủ.'),
});
export type OpsOutcome = z.infer<typeof OpsOutcomeSchema>;

/** The slice of a Messages API response the agent reads. */
export interface OpsResponse {
  content: Array<{ type: string; [key: string]: unknown }>;
  stop_reason: string | null;
  usage: RawUsage;
}

/** The slice of the Anthropic client the agent uses, so tests can hand in a fake. */
export interface OpsClient {
  beta: { messages: { create: (params: BetaMessageCreateParamsNonStreaming) => Promise<OpsResponse> } };
}

export interface ToolCall { name: string; input: string; result: string; isError: boolean; at: string }

export interface OpsRun {
  outcome: OpsOutcome | null;
  /** 'end_turn', 'refusal', 'turn_cap' (call cap), 'cost_cap' (USD cap), 'time_cap' (hub-side run clock) or the stop reason that ended it. */
  stop: string;
  model: string;
  calls: number;
  usage: UsageRecord[];
  costUsd: number;
  tools: ToolCall[];
  /** True when the run used programmatic tool calling (RT-1073). */
  ptc?: boolean;
}

export interface OpsTask {
  system: string;
  prompt: string;
  mcpUrl: string;
  token: string;
  policy: ToolPolicy;
  /** Caps of this run; the 'change' caps when unset. */
  limits?: OpsLimits;
  /**
   * How the hub reaches the console (opsTransport, RT-0607). Through a binding the tools run hub-side (opsAgentLoop.ts);
   * absent or plain fetch, the Messages API reaches mcpUrl itself as before.
   */
  transport?: OpsTransport;
  /**
   * Tools the hub runs itself (RT-0859: the repository reader under full access). Offering them needs the hub-side loop,
   * so a run with local tools goes through runHubOpsModel whatever the transport kind.
   */
  localTools?: readonly LocalTool[];
  /**
   * Programmatic tool calling (RT-1073): the model calls the console's tools from code it runs in the code-execution tool.
   * It needs the hub-side loop, so it is honoured only with a transport.
   */
  ptc?: boolean;
}


/**
 * Tools the hub's AI never gets, whatever a project's handover policy says: account administration is for people only,
 * after a step-up (ADR 0039).
 */
export const AI_BLOCKED_TOOLS: readonly string[] = ['library_account_action'];

/**
 * A set that accepts every name except the blocked ones (full access, RT-0857). Iteration still yields only the
 * declared tools; `has` is what the console filter asks.
 */
class OpenToolSet extends Set<string> {
  constructor(declared: Iterable<string>, private readonly accept: (name: string) => boolean) {
    super(declared);
  }

  override has(name: string): boolean {
    return this.accept(name);
  }
}

/**
 * The tools the hub's AI may call: declared read and write tools, minus the project's blocked ones and AI_BLOCKED_TOOLS.
 * With `full_access` every other tool of the console is allowed too; blocked ones still win.
 */
export function allowedToolNames(policy: ToolPolicy): Set<string> {
  const blocked = new Set([...policy.blocked_tools, ...(policy.owner_mode ? [] : AI_BLOCKED_TOOLS)]);
  const declared = [...policy.read_tools, ...(policy.read_only ? [] : policy.write_tools)].filter((name) => !blocked.has(name));
  if (!policy.full_access) return new Set(declared);
  // Read-only callers (the acceptance check) get every tool the name marks as a read, never a write (RT-0859).
  return new OpenToolSet(declared, (name) => !blocked.has(name) && (!policy.read_only || classifyTool(policy, name) === 'read'));
}

/** Every tool off by default; only declared read and write tools are turned on (all but the blocked ones with full access). */
export function toolsetFor(policy: ToolPolicy): BetaMessageCreateParamsNonStreaming['tools'] {
  const allowed = allowedToolNames(policy);
  if (policy.full_access && !policy.read_only) {
    const configs: Record<string, { enabled: boolean }> = {};
    for (const name of [...policy.blocked_tools, ...(policy.owner_mode ? [] : AI_BLOCKED_TOOLS)]) configs[name] = { enabled: false };
    return [{ type: 'mcp_toolset', mcp_server_name: SERVER, default_config: { enabled: true }, configs }];
  }
  const configs: Record<string, { enabled: boolean }> = {};
  for (const name of allowed) configs[name] = { enabled: true };
  return [{ type: 'mcp_toolset', mcp_server_name: SERVER, default_config: { enabled: false }, configs }];
}

const resultText = (content: unknown): string => {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map((c) => (c && typeof c === 'object' && 'text' in c ? String(c.text) : '')).join('\n');
  return '';
};

/** The JSON answer in the last text block, checked against the schema; null when it cannot be read. */
export function readOutcome(content: OpsResponse['content']): OpsOutcome | null {
  const last = [...content].reverse().find((b) => b.type === 'text' && typeof b.text === 'string');
  if (!last) return null;
  try {
    const parsed = OpsOutcomeSchema.safeParse(JSON.parse(String(last.text)));
    return parsed.success ? parsed.data : null;
  } catch (error) {
    console.warn(JSON.stringify({ event: 'ops_outcome_unreadable', error: String(error) }));
    return null;
  }
}

/** Output tokens one call may produce; the worst case of a call's cost is priced with it. */
export const OPS_MAX_TOKENS = 16_000;

/**
 * The most one call can cost: every input token written to the cache (1.25x the input price, the dearest way to send
 * it) and the whole output allowance.
 */
export function worstCallUsd(model: string, inputTokens: number): number {
  const [inPrice, outPrice] = PRICES[model] ?? DEAREST;
  return (inputTokens * inPrice * 1.25 + OPS_MAX_TOKENS * outPrice) / 1_000_000;
}

/** Rough token count of text before any call has measured it (about three characters per token, rounded up). */
export const tokensOf = (text: string): number => Math.ceil(text.length / 3);

/** Sent before the last call a cap allows: no more tools, answer with what was found so the run is not lost. */
export const CONCLUDE_NOW = 'Đã gần chạm trần lượt gọi hoặc chi phí của yêu cầu này. Không gọi thêm công cụ nào: kết luận ngay bằng đúng một đối tượng JSON theo lược đồ, với những gì đã kiểm tra được. '
  + 'Chỉ chọn done khi đã kiểm tra xong và yêu cầu đã được đáp ứng đầy đủ; nếu chưa, chọn needs_code hoặc needs_owner và ghi rõ điều đã thấy, điều còn thiếu trong verification.';

/**
 * Runs the agent within `limits`. Before each call its worst case (`worstCallUsd` on the input so far) must fit the
 * USD cap, else the run stops with 'cost_cap' without calling. The last call the caps allow (the call cap, or a second
 * worst case that would not fit) gets CONCLUDE_NOW with every tool off, so a partial outcome is still saved.
 */
export async function runOpsModel(client: OpsClient, model: string, task: OpsTask): Promise<OpsRun> {
  if (viaBinding(task.transport)) return runHubOpsModel(client, model, task, task.transport);
  if (task.transport && (task.localTools?.length || task.ptc)) return runHubOpsModel(client, model, task, task.transport);
  const messages: BetaMessageCreateParamsNonStreaming['messages'] = [{ role: 'user', content: task.prompt }];
  const run: OpsRun = { outcome: null, stop: 'turn_cap', model, calls: 0, usage: [], costUsd: 0, tools: [] };
  const pending = new Map<string, { name: string; input: string }>();
  const limits = task.limits ?? OPS_LIMITS.change;
  let inputTokens = tokensOf(task.system) + tokensOf(task.prompt);
  let concluding = false;
  let paused = false;
  for (;;) {
    const worst = worstCallUsd(model, inputTokens);
    if (run.calls >= limits.calls || run.costUsd + worst > limits.usd) {
      run.stop = run.calls >= limits.calls ? 'turn_cap' : 'cost_cap';
      console.info(JSON.stringify({ event: 'ops_agent_cap_reached', stop: run.stop, calls: run.calls, cost_usd: run.costUsd, limits }));
      return run;
    }
    const last = run.calls === limits.calls - 1 || run.costUsd + 2 * worst > limits.usd;
    // After pause_turn the server's tool loop must resume as it was; the conclusion is asked on the next own turn.
    if (last && !concluding && !paused) {
      concluding = true;
      messages.push({ role: 'user', content: CONCLUDE_NOW });
      console.info(JSON.stringify({ event: 'ops_agent_concluding', calls: run.calls, cost_usd: run.costUsd, limits }));
    }
    const response = await client.beta.messages.create({
      model,
      max_tokens: OPS_MAX_TOKENS,
      thinking: { type: 'adaptive' },
      // The instructions are identical for every call of a run (and every run of a job and project): cache them.
      system: [{ type: 'text', text: task.system, cache_control: { type: 'ephemeral' } }],
      messages,
      betas: [OPS_BETA],
      mcp_servers: [{ type: 'url', url: task.mcpUrl, name: SERVER, authorization_token: task.token }],
      tools: concluding ? toolsetFor({ read_tools: [], write_tools: [], blocked_tools: [] }) : toolsetFor(task.policy),
      output_config: { format: { type: 'json_schema', schema: outputSchema(OpsOutcomeSchema) } },
    });
    run.calls += 1;
    const usage = usageOf(model, response.usage);
    run.usage.push(usage);
    run.costUsd += usage.costUsd;
    // The next call re-sends this one's input and its whole answer, server tool results included.
    inputTokens = usage.fresh + usage.cacheRead + usage.cacheWrite + usage.outputTokens + tokensOf(JSON.stringify(response.content));
    for (const block of response.content) {
      if (block.type === 'mcp_tool_use') pending.set(String(block.id), { name: String(block.name), input: JSON.stringify(block.input ?? {}) });
      if (block.type === 'mcp_tool_result') {
        const use = pending.get(String(block.tool_use_id));
        run.tools.push({ name: use?.name ?? '?', input: use?.input ?? '', result: resultText(block.content), isError: block.is_error === true, at: new Date().toISOString() });
      }
    }
    paused = response.stop_reason === 'pause_turn';
    if (paused) {
      messages.push({ role: 'assistant', content: response.content as never });
      continue;
    }
    run.stop = response.stop_reason ?? 'unknown';
    if (response.stop_reason === 'end_turn') run.outcome = readOutcome(response.content);
    return run;
  }
}

export type OpsClientOptions = ClientOptions;
const DEFAULT_CLIENT: OpsClientOptions = { timeoutMs: 300_000, maxRetries: 1, gateway: true };

/** The real client; null without an API key (the ops agent is then off). */
export function anthropicOpsClient(env: Env, options: OpsClientOptions = DEFAULT_CLIENT): OpsClient | null {
  const client = anthropicClient(env, options);
  if (!client) return null;
  return { beta: { messages: { create: async (params) => (await client.beta.messages.create(params)) as unknown as OpsResponse } } };
}
