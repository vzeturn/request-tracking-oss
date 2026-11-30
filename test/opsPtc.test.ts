import { describe, expect, it } from 'vitest';
import type { OpsClient, OpsResponse, OpsTask } from '../src/ai/opsAgent';
import { PTC_TOOL, runHubOpsModel } from '../src/ai/opsAgentLoop';
import { opsTransport } from '../src/services/opsTransport';
import { PTC_KEY, isPtc, ptcActive, ptcAb } from '../src/services/ptcSetting';
import { setSetting } from '../src/services/settings';
import { createRequest } from '../src/services/requests';
import { FEATURE, PARTNER, ctxOf, testEnv } from './d1';

const URL_ = 'https://ops.example.com/mcp';
const consoleBinding = {
  fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
    const msg = JSON.parse(await new Request(input, init).text()) as { id?: number; method: string };
    if (msg.id === undefined) return new Response(null, { status: 202 });
    const result = msg.method === 'initialize' ? { protocolVersion: '2025-06-18', capabilities: {} }
      : msg.method === 'tools/list' ? { tools: [{ name: 'find_order', description: 'd', inputSchema: { type: 'object', properties: {} } }] }
      : { content: [{ type: 'text', text: 'ok' }] };
    return Response.json({ jsonrpc: '2.0', id: msg.id, result }, { headers: { 'mcp-session-id': 's' } });
  },
};
const usage = { input_tokens: 100, output_tokens: 50 };
const programmatic = (container: string): OpsResponse & { container: { id: string } } => ({
  stop_reason: 'tool_use', usage, container: { id: container },
  content: [
    { type: 'server_tool_use', id: 's1', name: 'code_execution', input: { code: 'x' } },
    { type: 'tool_use', id: 't1', name: 'find_order', input: {}, caller: { type: PTC_TOOL, tool_id: 's1' } },
    { type: 'tool_use', id: 't2', name: 'find_order', input: {}, caller: { type: PTC_TOOL, tool_id: 's1' } },
  ],
});
const done = (): OpsResponse => ({
  stop_reason: 'end_turn', usage,
  content: [{ type: 'text', text: JSON.stringify({ outcome: 'done', answer: 'a', verification: 'v', actions: [], owner_question: '', owner_options: [], missing_tools: [] }) }],
});

function scripted(responses: OpsResponse[]) {
  const params: Array<Record<string, unknown>> = [];
  const client: OpsClient = { beta: { messages: { create: async (p) => {
    params.push(JSON.parse(JSON.stringify(p)) as Record<string, unknown>);
    return responses[Math.min(params.length - 1, responses.length - 1)]!;
  } } } };
  return { client, params };
}
const taskOf = (ptc: boolean, limits?: OpsTask['limits']): OpsTask => ({
  system: 's', prompt: 'p', mcpUrl: URL_, token: 'tok', policy: { read_tools: ['find_order'], write_tools: [], blocked_tools: [] }, ptc, ...(limits ? { limits } : {}),
});
const transport = () => opsTransport(testEnv({ OPS_PAD_ORDER: consoleBinding } as never), 'pad-order');

describe('programmatic tool calling (RT-1073)', () => {
  it('is off unless the setting says on', async () => {
    expect(['', '0', 'off', 'x'].map(ptcActive)).toEqual([false, false, false, false]);
    expect(['1', 'on', ' TRUE '].map(ptcActive)).toEqual([true, true, true]);
    const env = testEnv({} as never);
    expect(await isPtc(env)).toBe(false);
    await setSetting(env, PTC_KEY, 'on', new Date().toISOString());
    expect(await isPtc(env)).toBe(true);
  });

  it('off: tools carry no caller and no code execution', async () => {
    const { client, params } = scripted([done()]);
    const run = await runHubOpsModel(client, 'claude-sonnet-5-5', taskOf(false), transport());
    expect(run.ptc).toBeUndefined();
    expect(JSON.stringify(params[0]!.tools)).not.toContain(PTC_TOOL);
  });

  it('on: offers code execution, answers programmatic tool_use with tool_result only and reuses the container', async () => {
    const { client, params } = scripted([programmatic('c1'), done()]);
    const run = await runHubOpsModel(client, 'claude-sonnet-5-5', taskOf(true), transport());
    expect(run).toMatchObject({ ptc: true, stop: 'end_turn', calls: 2 });
    expect(params[0]!.tools).toEqual([
      { type: PTC_TOOL, name: 'code_execution' },
      expect.objectContaining({ name: 'find_order', allowed_callers: [PTC_TOOL] }),
    ]);
    expect(params[0]).not.toHaveProperty('container');
    expect(params[1]).toMatchObject({ container: 'c1' });
    const messages = params[1]!.messages as Array<{ role: string; content: Array<{ type: string }> }>;
    const reply = messages[messages.length - 1]!;
    expect(reply.role).toBe('user');
    expect(reply.content.map((b) => b.type)).toEqual(['tool_result', 'tool_result']);
    expect(run.tools.map((t) => t.name)).toEqual(['find_order', 'find_order']);
  });

  it('on: the conclusion is not appended to a tool_result-only reply while code waits for results', async () => {
    const { client, params } = scripted([programmatic('c1'), done()]);
    // Two calls allowed: the second is the last one, which would normally carry CONCLUDE_NOW.
    await runHubOpsModel(client, 'claude-sonnet-5-5', taskOf(true, { calls: 2, usd: 100 }), transport());
    const messages = params[1]!.messages as Array<{ content: unknown }>;
    expect(JSON.stringify(messages[messages.length - 1]!.content)).not.toContain('Đã gần chạm trần');
    expect(params[1]).not.toHaveProperty('tool_choice');
  });

  it('ptcAb: completion rate and USD per run for each arm', async () => {
    const env = testEnv({} as never);
    const raw = (env.DB as unknown as { raw: { exec: (sql: string) => void } }).raw;
    const row = async (ptc: number, state: string, cost: number) => {
      const created = await createRequest(ctxOf(env, PARTNER), FEATURE);
      raw.exec(`INSERT INTO ops_runs (request_id, state, cost_usd, calls, ptc, created_at, finished_at) VALUES (${created.id}, '${state}', ${cost}, 3, ${ptc}, '2026-11-24T01:00:00Z', '2026-11-24T01:05:00Z')`);
    };
    await row(0, 'done', 2); await row(0, 'needs_code', 2); await row(1, 'done', 1); await row(1, 'done', 1);
    expect(await ptcAb(env, '2026-11-01T00:00:00Z')).toEqual([
      { ptc: 0, runs: 2, done: 1, doneRate: 0.5, usdPerRun: 2, usdPerDone: 4, calls: 6 },
      { ptc: 1, runs: 2, done: 2, doneRate: 1, usdPerRun: 1, usdPerDone: 1, calls: 6 },
    ]);
  });
});
