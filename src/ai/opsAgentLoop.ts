import type { MessageCreateParamsNonStreaming as BetaMessageCreateParamsNonStreaming } from '@anthropic-ai/sdk/resources/beta/messages/messages';
import { redact } from '../services/evidence';
import { McpSession, type McpTool } from '../services/mcpClient';
import { MAX_ARGS_BYTES, type OpsTransport } from '../services/opsTransport';
import {
  CONCLUDE_NOW, OPS_LIMITS, OPS_MAX_TOKENS, OpsOutcomeSchema, allowedToolNames, readOutcome, tokensOf, worstCallUsd,
  type OpsClient, type OpsResponse, type OpsRun, type OpsTask,
} from './opsAgent';
import { outputSchema } from './outputSchema';
import { untrusted } from './untrusted';
import { usageOf } from './usage';

/**
 * Hub-side tool use (RT-0607, ADR 0096). A channel reached through a Worker binding cannot be handed to the Messages API
 * as an `mcp_servers` URL: Anthropic's servers fetch from the Internet, and the binding exists only inside the hub. For
 * such a channel the hub lists the console's tools itself (McpSession over the project's transport), gives the model the
 * allowed ones as ordinary tools, and runs each tool_use here. A tool outside the allowed set is refused here, never sent.
 */

/** One tool result handed back to the model at most this long; the rest is cut (a fuse against a runaway answer). */
export const HUB_TOOL_TEXT_MAX = 60_000;

/**
 * Wall-clock budget of one hub-side ops run. Its tool calls now run inside the hub's cron invocation (15 minutes at most,
 * claim lease 30 minutes), so the run stops with 'time_cap' before the next call once this is spent, and asks for the
 * conclusion (CONCLUDE_NOW) from HUB_CONCLUDE_AFTER_MS on.
 */
export const HUB_RUN_MS = 8 * 60_000;
export const HUB_CONCLUDE_AFTER_MS = 6 * 60_000;

type Tools = NonNullable<BetaMessageCreateParamsNonStreaming['tools']>;
type Messages = BetaMessageCreateParamsNonStreaming['messages'];
/** `text` is the masked answer (for the run's tool log); `framed` is what the model gets (untrusted data block). */
export interface HubToolResult { text: string; framed: string; isError: boolean }

const refused = (text: string): HubToolResult => ({ text, framed: text, isError: true });

const toTool = (tool: McpTool) => ({
  name: tool.name,
  ...(tool.description ? { description: tool.description } : {}),
  input_schema: { ...(tool.inputSchema ?? {}), type: 'object' as const },
});

const clip = (text: string): string =>
  text.length > HUB_TOOL_TEXT_MAX ? `${text.slice(0, HUB_TOOL_TEXT_MAX)}\n…(cắt bớt, còn ${text.length - HUB_TOOL_TEXT_MAX} ký tự)` : text;

/**
 * A tool the hub runs itself beside the console's (RT-0859): the repository reader (repo_file, repo_changes, repo_tree, repo_search) under full
 * access. Its answer is masked and framed like a console answer.
 */
export interface LocalTool {
  tool: McpTool;
  run(args: Record<string, unknown>): Promise<{ text: string; isError: boolean }>;
}

/** A project's console as seen by the hub's AI: only the allowed tools are listed, and only they can be called. */
export class HubConsole {
  private readonly names: Set<string>;
  private readonly local: Map<string, LocalTool>;

  private constructor(
    private readonly session: McpSession, private readonly secrets: readonly string[], readonly tools: Tools, local: readonly LocalTool[] = [],
    private readonly publicValues: readonly string[] = [],
  ) {
    this.names = new Set(tools.map((t) => String((t as { name: string }).name)));
    this.local = new Map(local.map((l) => [l.tool.name, l]));
  }

  /**
   * Opens the console over `transport` and keeps the tools `allowed` accepts, minus `reserved` names (the hub's own
   * client tools, which must keep their name). The kit values to mask are loaded first: without them nothing is sent
   * (fail closed, as /mcp/ops). Throws when the console cannot be read; the error never carries the key.
   * `publicValues` (RT-1621: a ship verify's merge SHA) stay readable in tool answers; see redact().
   */
  static async open(
    url: string, token: string, transport: OpsTransport, allowed: ReadonlySet<string>, reserved: readonly string[] = [], local: readonly LocalTool[] = [],
    publicValues: readonly string[] = [],
  ): Promise<HubConsole> {
    let secrets: string[];
    try {
      secrets = [...(transport.kitValues ? await transport.kitValues() : []), token];
    } catch (error) {
      console.error(JSON.stringify({ event: 'ops_hub_kit_unavailable', binding: transport.binding, error: redact(String(error), [token]).slice(0, 300) }));
      throw new Error('the hub cannot open this project\'s kit to mask the console\'s answers; nothing was sent to the console', { cause: error });
    }
    const session = new McpSession(url, token, transport.fetch);
    let listed: McpTool[];
    try {
      await session.open();
      listed = await session.tools();
    } catch (error) {
      throw new Error(`ops console unreachable through ${transport.binding ?? 'fetch'}: ${redact(String(error), secrets).slice(0, 300)}`);
    }
    const own = local.map((l) => l.tool.name);
    const tools = [
      ...listed.filter((t) => allowed.has(t.name) && !reserved.includes(t.name) && !own.includes(t.name))
        .map((t) => ({ ...toTool(t), ...(t.description ? { description: redact(t.description, secrets) } : {}) })),
      ...local.map((l) => toTool(l.tool)),
    ];
    console.info(JSON.stringify({ event: 'ops_hub_console_open', binding: transport.binding, kind: transport.kind, tools: tools.length, local: own.length }));
    return new HubConsole(session, secrets, tools, local, publicValues);
  }

  has(name: string): boolean {
    return this.names.has(name);
  }

  /**
   * Runs one tool_use. A name not listed (blocked, unlisted, write in a read-only check) or arguments over MAX_ARGS_BYTES
   * are refused without a call. The answer is masked with the kit values and framed as untrusted data (RT-0503).
   */
  async call(name: string, input: unknown): Promise<HubToolResult> {
    if (!this.has(name)) {
      console.warn(JSON.stringify({ event: 'ops_hub_tool_refused', tool: name, reason: 'not_allowed' }));
      return refused(`REFUSED: ${name || '(no name)'} is not allowed by this project's tool policy; it was not called.`);
    }
    const args = typeof input === 'object' && input !== null && !Array.isArray(input) ? input as Record<string, unknown> : {};
    if (new TextEncoder().encode(JSON.stringify(args)).byteLength > MAX_ARGS_BYTES) {
      console.warn(JSON.stringify({ event: 'ops_hub_tool_refused', tool: name, reason: 'too_large' }));
      return refused(`REFUSED: arguments are larger than ${MAX_ARGS_BYTES / 1024} KB; ${name} was not called.`);
    }
    const local = this.local.get(name);
    try {
      const result = local ? await local.run(args) : await this.session.call(name, args);
      const text = clip(redact(result.text, this.secrets, this.publicValues));
      return { text, framed: untrusted(local ? 'repo_tool' : 'console_tool', text), isError: result.isError };
    } catch (error) {
      console.error(JSON.stringify({ event: 'ops_hub_tool_failed', tool: name, error: redact(String(error), this.secrets).slice(0, 300) }));
      return refused('INTERNAL: the project console did not answer this call.');
    }
  }
}

/** The code-execution tool version and the caller type its tool_use blocks carry (RT-1073). */
export const PTC_TOOL = 'code_execution_20260120';

/** Tools offered for programmatic calling: each ops tool may be called from code, and the code-execution tool is added. */
export function ptcTools(tools: Tools): Tools {
  return [
    { type: PTC_TOOL, name: 'code_execution' } as never,
    ...tools.map((t) => ({ ...t, allowed_callers: [PTC_TOOL] }) as never),
  ];
}

const isProgrammatic = (block: { [key: string]: unknown }): boolean =>
  typeof block.caller === 'object' && block.caller !== null && (block.caller as { type?: string }).type === PTC_TOOL;

/** Adds a text block to the last user turn (after tool results) or as a new user turn. */
function addUserText(messages: Messages, text: string): void {
  const last = messages[messages.length - 1];
  if (last?.role === 'user' && Array.isArray(last.content)) {
    (last.content as unknown[]).push({ type: 'text', text });
    return;
  }
  messages.push({ role: 'user', content: text });
}

/**
 * The ops agent's run with hub-side tools: the same caps as runOpsModel (calls, USD with the worst case priced before
 * each call, OPS_MAX_TOKENS, CONCLUDE_NOW on the last call the caps allow, with every tool then off), plus the wall-clock
 * HUB_RUN_MS, since the tool calls now take the hub's own time.
 */
export async function runHubOpsModel(
  client: OpsClient, model: string, task: OpsTask, transport: OpsTransport, now: () => number = Date.now,
): Promise<OpsRun> {
  const started = now();
  const hub = await HubConsole.open(task.mcpUrl, task.token, transport, allowedToolNames(task.policy), ['code_execution'], task.localTools ?? []);
  const messages: Messages = [{ role: 'user', content: task.prompt }];
  const ptc = task.ptc === true && hub.tools.length > 0;
  const offered = ptc ? ptcTools(hub.tools) : hub.tools;
  const run: OpsRun = { outcome: null, stop: 'turn_cap', model, calls: 0, usage: [], costUsd: 0, tools: [], ...(ptc ? { ptc } : {}) };
  const limits = task.limits ?? OPS_LIMITS.change;
  let inputTokens = tokensOf(task.system) + tokensOf(task.prompt) + tokensOf(JSON.stringify(offered));
  let concluding = false;
  // Programmatic calls: the code-execution container is reused, and while it waits for results the user turn may hold
  // tool_result blocks only, so the conclusion is asked once it is not waiting.
  let container: string | undefined;
  let awaiting = false;
  for (;;) {
    const elapsed = now() - started;
    if (elapsed >= HUB_RUN_MS) {
      run.stop = 'time_cap';
      console.info(JSON.stringify({ event: 'ops_agent_cap_reached', stop: run.stop, calls: run.calls, cost_usd: run.costUsd, elapsed_ms: elapsed }));
      return run;
    }
    const worst = worstCallUsd(model, inputTokens);
    if (run.calls >= limits.calls || run.costUsd + worst > limits.usd) {
      run.stop = run.calls >= limits.calls ? 'turn_cap' : 'cost_cap';
      console.info(JSON.stringify({ event: 'ops_agent_cap_reached', stop: run.stop, calls: run.calls, cost_usd: run.costUsd, limits }));
      return run;
    }
    if (!concluding && !awaiting && (run.calls >= limits.calls - 1 || run.costUsd + 2 * worst > limits.usd || elapsed >= HUB_CONCLUDE_AFTER_MS)) {
      concluding = true;
      addUserText(messages, CONCLUDE_NOW);
      console.info(JSON.stringify({ event: 'ops_agent_concluding', calls: run.calls, cost_usd: run.costUsd, limits }));
    }
    const response: OpsResponse = await client.beta.messages.create({
      model,
      max_tokens: OPS_MAX_TOKENS,
      thinking: { type: 'adaptive' },
      system: [{ type: 'text', text: task.system, cache_control: { type: 'ephemeral' } }],
      messages,
      // The tools stay listed once used (the conversation holds tool_use blocks); concluding turns them off instead.
      ...(container ? { container } : {}),
      ...(hub.tools.length ? { tools: offered, ...(concluding ? { tool_choice: { type: 'none' as const } } : {}) } : {}),
      output_config: { format: { type: 'json_schema', schema: outputSchema(OpsOutcomeSchema) } },
    });
    run.calls += 1;
    const answered = (response as { container?: { id?: string } | null }).container?.id;
    if (answered) container = answered;
    const usage = usageOf(model, response.usage);
    run.usage.push(usage);
    run.costUsd += usage.costUsd;
    inputTokens = usage.fresh + usage.cacheRead + usage.cacheWrite + usage.outputTokens + tokensOf(JSON.stringify(response.content));
    if (response.stop_reason === 'tool_use' || response.stop_reason === 'pause_turn') {
      messages.push({ role: 'assistant', content: response.content as never });
      const results = [];
      const uses = response.content.filter((b) => b.type === 'tool_use');
      awaiting = uses.some(isProgrammatic);
      for (const block of uses) {
        const result = await hub.call(String(block.name), block.input);
        run.tools.push({ name: String(block.name), input: JSON.stringify(block.input ?? {}), result: result.text, isError: result.isError, at: new Date().toISOString() });
        results.push({ type: 'tool_result' as const, tool_use_id: String(block.id), content: result.framed, is_error: result.isError });
      }
      if (results.length) {
        messages.push({ role: 'user', content: results as never });
        inputTokens += tokensOf(JSON.stringify(results));
      }
      continue;
    }
    awaiting = false;
    run.stop = response.stop_reason ?? 'unknown';
    if (response.stop_reason === 'end_turn') run.outcome = readOutcome(response.content);
    return run;
  }
}
