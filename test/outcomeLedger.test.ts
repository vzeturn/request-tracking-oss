import { describe, expect, it } from 'vitest';
import { handleCloudMcp } from '../src/mcp/cloud';
import { callTool } from '../src/mcp/tools';
import { handleDispatch } from '../src/mcp/dispatch';
import type { BatchResult } from '../src/services/batches';
import { openOutcome, outcomeLedger, refreshOutcomes, settleFromWait, settleOutcome, summarise } from '../src/services/outcomeLedger';
import { createRequest } from '../src/services/requests';
import { act } from '../src/services/workflow';
import { AGENT, FEATURE, OWNER, PARTNER, VIEWER, ctxOf, testEnv } from './d1';

/** RT-1043 (ADR 0131): the outcome ledger records each hand-over, settles it and reports rates by route. */

const none = () => undefined;
const NOW = Date.now();
const HOUR = 3600_000;

async function setup() {
  const env = testEnv({ FILE_LINK_SECRET: 'test-secret', CLOUD_DISPATCH_TOKEN: 'dispatch-secret', CLOUD_DISPATCH_TOKEN_2: 'dispatch-secret-2' } as never);
  await env.DB.prepare("UPDATE projects SET github = 'example-org/acme-pad-order' WHERE id = 'pad-order'").run();
  const made = await createRequest(ctxOf(env, PARTNER), { ...FEATURE, title: 'Yêu cầu cần sổ kết quả' });
  await act(ctxOf(env, OWNER), made.id, 'approve');
  await env.DB.prepare('UPDATE events SET created_at = ?').bind(new Date(NOW - 10 * HOUR).toISOString()).run(); // history before any hand-over
  return { env, id: made.id };
}

/** One dispatch ask through the door, as lead.sh does it. */
async function dispatchBatch(env: ReturnType<typeof testEnv>, _defer: () => void, _now?: number, _project?: string, _size?: number, _lane?: null, account = 'account-1'): Promise<BatchResult> {
  const token = account === 'account-1' ? 'dispatch-secret' : `dispatch-secret-${account.slice(-1)}`;
  const res = await handleDispatch(env, new Request('https://rt.test/mcp/dispatch', {
    method: 'POST', headers: { Authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ mode: 'batch' }),
  }), none);
  return await res.json() as BatchResult;
}
const call = (env: ReturnType<typeof testEnv>, token: string, name: string, args: Record<string, unknown> = {}) =>
  handleCloudMcp(env, new Request('https://rt.test/mcp/cloud', {
    method: 'POST', headers: { Authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  }), none);
const resultOf = async (response: Response) =>
  ((await response.json()) as { result: { content: Array<{ text: string }>; isError?: boolean } }).result;
const rows = async (env: ReturnType<typeof testEnv>) => (await env.DB.prepare('SELECT * FROM dispatch_outcomes ORDER BY id').all<Record<string, unknown>>()).results;

describe('dispatch hand-over', () => {
  it('opens a row with route, account and project when a request is granted', async () => {
    const { env, id } = await setup();
    const batch = await dispatchBatch(env, none, NOW, undefined, 1, null, 'account-2');
    expect(batch.state).toBe('batch');
    const [row] = await rows(env);
    expect(row).toMatchObject({ request_id: id, project_id: 'pad-order', account: 'account-2', session: 'lead', outcome: 'open', rework: 0 });
    expect(String(row!.model)).not.toBe('');
    expect(String(row!.tier)).not.toBe('');
  });

  it('records a single standby hand-over, and nothing when the answer is idle', async () => {
    const { env, id } = await setup();
    const ask = (body: object) => handleDispatch(env, new Request('https://rt.test/mcp/dispatch', {
      method: 'POST', headers: { Authorization: 'Bearer dispatch-secret', 'content-type': 'application/json' }, body: JSON.stringify(body),
    }), none);
    expect(((await (await ask({})).json()) as { state: string }).state).toBe('work');
    expect(await rows(env)).toEqual([expect.objectContaining({ request_id: id, session: 'standby', account: 'account-1', outcome: 'open' })]);
    expect(((await (await ask({})).json()) as { state: string }).state).toBe('idle');
    expect(await rows(env)).toHaveLength(1);
  });

  it('settles as delivered on deliver, with rounds and minutes', async () => {
    const { env } = await setup();
    const batch = await dispatchBatch(env, none, NOW, undefined, 1, null, 'account-1');
    if (batch.state !== 'batch') throw new Error('no batch');
    const item = batch.items[0]!;
    await call(env, item.pass.token, 'record_review', { verdict: 'fail', rounds: 1, reviewer: 'opus', findings: 'x' });
    await call(env, item.pass.token, 'record_review', { verdict: 'pass', rounds: 2, reviewer: 'opus' });
    const out = await resultOf(await call(env, item.pass.token, 'deliver', {
      id: item.code, solution: 'Đã sửa, commit 3f9c2ab', result: 'Chạy đúng trên console, thấy kết quả khớp', verification: '1. Nơi kiểm tra: https://rt.test — thấy 1 phiếu tổng và 3 phiếu món\n2. Nơi kiểm tra: https://rt.test — thấy công tắc theo máy in',
      tests: { command: 'pnpm vitest run test/x.test.ts', passed: 4, failed: 0 },
    }));
    expect(out.content[0]!.text).not.toMatch(/^(FORBIDDEN|INVALID)/);
    expect(out.isError).toBeUndefined();
    expect((await rows(env))[0]).toMatchObject({ outcome: 'delivered', review_rounds: 2, failed_rounds: 1 });
    expect(String((await rows(env))[0]!.settled_at)).not.toBe('');
  });

  it('set_waiting with an empty waiting_on (work continues) leaves the row open', async () => {
    const { env } = await setup();
    const batch = await dispatchBatch(env, none, NOW, undefined, 1, null, 'account-1');
    if (batch.state !== 'batch') throw new Error('no batch');
    await call(env, batch.items[0]!.pass.token, 'set_waiting', { id: batch.items[0]!.code, waiting_on: '' });
    expect((await rows(env))[0]).toMatchObject({ outcome: 'open' });
    await call(env, batch.items[0]!.pass.token, 'set_waiting', { id: batch.items[0]!.code, waiting_on: 'owner', note: 'cần quyết định', options: ['A', 'B'] });
    expect((await rows(env))[0]).toMatchObject({ outcome: 'waiting_owner' });
  });

  it('settles from the wait a self-parking tool left, but not from the dispatch\'s own park', async () => {
    const { env, id } = await setup();
    const batch = await dispatchBatch(env, none, NOW, undefined, 1, null, 'account-1');
    if (batch.state !== 'batch') throw new Error('no batch');
    await settleFromWait(env, id, NOW + 1000);
    expect((await rows(env))[0]).toMatchObject({ outcome: 'open' }); // parked by the grant itself
    await env.DB.prepare("UPDATE requests SET waiting_on = 'hub', waiting_note = 'Chờ hub cấp quyền' WHERE id = ?").bind(id).run();
    await settleFromWait(env, id, NOW + 2000);
    expect((await rows(env))[0]).toMatchObject({ outcome: 'parked' });
  });

  it('settles a wait on the owner and a scheduled wait differently', async () => {
    const { env, id } = await setup();
    await dispatchBatch(env, none, NOW, undefined, 1, null, 'account-1');
    await settleOutcome(env, id, 'waiting_owner', NOW + 1000);
    expect((await rows(env))[0]).toMatchObject({ outcome: 'waiting_owner' });
    await settleOutcome(env, id, 'parked', NOW + 2000); // no open row: nothing changes
    expect((await rows(env))[0]).toMatchObject({ outcome: 'waiting_owner' });
  });
});

describe('sweep', () => {
  const route = { tier: 'hard', model: 'sonnet', effort: 'high', reviewer: 'opus', lead_may_do: true, reason: '' } as never;
  const open = (env: ReturnType<typeof testEnv>, id: number, ago: number) =>
    openOutcome(env, { request_id: id, project_id: 'pad-order', account: 'account-1', session: 'lead', route }, NOW - ago);

  it('closes a stale open row as empty when no session event is on the request, returned when a session did', async () => {
    const { env, id } = await setup();
    const other = await createRequest(ctxOf(env, PARTNER), { ...FEATURE, title: 'Yêu cầu thứ hai' });
    await open(env, id, 6 * HOUR);
    await open(env, other.id, 6 * HOUR);
    await env.DB.prepare("INSERT INTO events (request_id, kind, actor, actor_kind, detail, created_at) VALUES (?, 'comment', 'Chủ dự án', 'owner', '', ?)").bind(id, new Date(NOW - 5 * HOUR).toISOString()).run();
    await env.DB.prepare("INSERT INTO events (request_id, kind, actor, actor_kind, detail, created_at) VALUES (?, 'comment', 'AI (cloud)', 'agent', '', ?)").bind(other.id, new Date(NOW - 5 * HOUR).toISOString()).run();
    expect((await refreshOutcomes(env, NOW)).closed).toBe(2);
    const out = await rows(env);
    expect(out.find((r) => r.request_id === id)).toMatchObject({ outcome: 'empty' });
    expect(out.find((r) => r.request_id === other.id)).toMatchObject({ outcome: 'returned' });
  });

  it('leaves a fresh open row alone and closes the earlier one when the request is handed over again', async () => {
    const { env, id } = await setup();
    await open(env, id, 30 * 60_000);
    expect((await refreshOutcomes(env, NOW)).closed).toBe(0);
    await open(env, id, 0);
    expect((await rows(env)).map((r) => r.outcome)).toEqual(['empty', 'open']);
  });

  it('flags a delivered row reopened afterwards as rework and ties the measured cost, split over the session\'s requests', async () => {
    const { env, id } = await setup();
    const other = await createRequest(ctxOf(env, PARTNER), { ...FEATURE, title: 'Yêu cầu thứ hai' });
    await open(env, id, 2 * HOUR);
    await settleOutcome(env, id, 'delivered', NOW - HOUR);
    const at = new Date(NOW - 20 * 60_000).toISOString(); // the usage link lands after the delivery (settled NOW - 1h)
    await env.DB.prepare("INSERT INTO ai_session_usage (session_id, day, slot, model, machine, list_cost_usd, received_at) VALUES ('s1', '2026-11-24', 0, 'opus', 'cloud-a1', 6, ?)").bind(at).run();
    for (const rid of [id, other.id]) await env.DB.prepare("INSERT INTO ai_session_requests (session_id, request_id, account, created_at) VALUES ('s1', ?, 'account-1', ?)").bind(rid, at).run();
    await env.DB.prepare("INSERT INTO events (request_id, kind, actor, actor_kind, detail, created_at) VALUES (?, 'action:reopen', 'Chủ dự án', 'owner', '', ?)").bind(id, new Date(NOW - 10 * 60_000).toISOString()).run();
    await refreshOutcomes(env, NOW);
    expect((await rows(env))[0]).toMatchObject({ outcome: 'delivered', rework: 1, cost_usd: 3 });
  });
});

describe('report', () => {
  it('summarises rates and cost per delivery', () => {
    const g = summarise('sonnet', [
      { outcome: 'delivered', rework: 1, cost_usd: 4, minutes: 10 }, { outcome: 'delivered', rework: 0, cost_usd: 2, minutes: 20 },
      { outcome: 'empty', rework: 0, cost_usd: 0, minutes: 180 }, { outcome: 'open', rework: 0, cost_usd: 0, minutes: 0 },
    ]);
    expect(g).toMatchObject({ handovers: 4, delivered: 2, empty: 1, open: 1, delivered_pct: 66.7, empty_pct: 33.3, rework_pct: 50, cost_usd: 6, cost_per_delivery_usd: 3, avg_minutes: 70 });
    expect(summarise('x', [])).toMatchObject({ delivered_pct: null, cost_per_delivery_usd: null, avg_minutes: null });
  });

  it('groups by model, account and tier within the window, and is staff-only over MCP', async () => {
    const { env, id } = await setup();
    await dispatchBatch(env, none, NOW, undefined, 1, null, 'account-2');
    await settleOutcome(env, id, 'delivered', NOW + 60_000);
    await env.DB.prepare("INSERT INTO dispatch_outcomes (request_id, project_id, account, model, tier, granted_at, settled_at, outcome) VALUES (?, 'pad-order', 'account-1', 'old', 'easy', ?, ?, 'delivered')")
      .bind(id, new Date(NOW - 40 * 86_400_000).toISOString(), new Date(NOW - 40 * 86_400_000).toISOString()).run();
    const ledger = await outcomeLedger(env, { days: 14 }, NOW + 120_000);
    expect(ledger.total).toMatchObject({ handovers: 1, delivered: 1 });
    expect(ledger.by_account).toEqual([expect.objectContaining({ key: 'account-2', delivered: 1 })]);
    expect(ledger.recent[0]).toMatchObject({ outcome: 'delivered', account: 'account-2' });
    const viaMcp = await callTool(env, ctxOf(env, AGENT), 'get_outcome_ledger', { days: 60 });
    expect(JSON.parse((viaMcp.content[0] as { text: string }).text).total.handovers).toBe(2);
    const refused = await callTool(env, ctxOf(env, VIEWER), 'get_outcome_ledger', {});
    expect(refused.isError).toBe(true);
  });
});
