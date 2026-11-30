import { describe, expect, it } from 'vitest';
import worker from '../src/index';
import { callTool } from '../src/mcp/tools';
import { PARTNER_TOOLS } from '../src/mcp/partnerTools';
import { AGENT, PARTNER, ctxOf, testEnv } from './d1';

/** RT-0520 (criterion 1): goals over MCP, with the same permission rules as the web. */

const exec = { waitUntil: (work: Promise<unknown>) => { void work.catch(() => undefined); }, passThroughOnException() {} };
const rpc = (env: unknown, method: string, params: unknown = {}) =>
  (worker as { fetch: (r: Request, e: unknown, c: unknown) => Promise<Response> }).fetch(new Request('https://rt.test/mcp', {
    method: 'POST', headers: { Authorization: 'Bearer mcp-token', 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  }), env, exec);

const GOAL = {
  project_id: 'pad-order', title: 'Giảm lỗi đồng bộ Harbor một nửa', metric: 'open_bugs', direction: 'down',
  target: 2, deadline: '2099-01-01', budget_usd: 1.5,
};

describe('goal MCP tools', () => {
  it('lists the four goal tools on /mcp, never on the partner endpoint', async () => {
    const listed = await (await rpc(testEnv(), 'tools/list')).json() as { result: { tools: { name: string }[] } };
    expect(listed.result.tools.map((t) => t.name)).toEqual(expect.arrayContaining(['list_goals', 'create_goal', 'update_goal', 'close_goal']));
    expect(PARTNER_TOOLS.map((t) => t.name)).not.toContain('create_goal');
  });

  it('creates, lists, updates and closes a goal', async () => {
    const env = testEnv();
    const ctx = ctxOf(env, AGENT);
    const made = await callTool(env, ctx, 'create_goal', GOAL);
    expect(made.isError).toBeUndefined();
    const goal = JSON.parse((made.content[0] as { text: string }).text) as { id: number; status: string; budget_usd: number };
    expect(goal).toMatchObject({ status: 'open', budget_usd: 1.5 });
    const list = JSON.parse((await callTool(env, ctx, 'list_goals', { project_id: 'pad-order' })).content[0]!.text as string) as { id: number }[];
    expect(list.map((g) => g.id)).toEqual([goal.id]);
    const updated = await callTool(env, ctx, 'update_goal', { id: goal.id, target: 1, budget_usd: 2 });
    expect(JSON.parse(updated.content[0]!.text as string)).toMatchObject({ target: 1, budget_usd: 2 });
    const closed = await callTool(env, ctx, 'close_goal', { id: goal.id, note: 'Xong việc' });
    expect(JSON.parse(closed.content[0]!.text as string)).toMatchObject({ status: 'closed', status_note: 'Xong việc' });
  });

  it('refuses a partner and invalid input with a readable error', async () => {
    const env = testEnv();
    const denied = await callTool(env, ctxOf(env, PARTNER), 'list_goals', {});
    expect(denied.isError).toBe(true);
    expect(denied.content[0]!.text).toMatch(/^FORBIDDEN/);
    const bad = await callTool(env, ctxOf(env, AGENT), 'create_goal', { ...GOAL, metric: 'free_sql' });
    expect(bad.isError).toBe(true);
    expect(bad.content[0]!.text).toMatch(/^VALIDATION|^INVALID/);
  });
});
