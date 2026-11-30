import { describe, expect, it } from 'vitest';
import { ctxOf, testEnv, AGENT, FEATURE, OWNER, PARTNER, VIEWER, approveIfPending } from './d1';
import type { OpsClient } from '../src/ai/opsAgent';
import type { OpsResponse } from '../src/ai/opsAgent';
import { createRequest } from '../src/services/requests';
import { callTool } from '../src/mcp/tools';
import { routeAndRecord, routeWork, type WorkRoute } from '../src/services/workRouting';
import {
  COMPARE_TARGET, applyRecommendation, floorOf, parseRouterSetting, recommend, riskOf, setModelRouter, type Suggestion,
} from '../src/services/modelRouter';
import { modelRouterReport, runModelRouter } from '../src/services/modelRouterRun';
import { isFirstAccepted, openOutcome, refreshOutcomes, settleOutcome } from '../src/services/outcomeLedger';
import { relevance } from '../src/services/banditRouter';
import { setSetting } from '../src/services/settings';

const NOW = Date.parse('2026-11-28T10:00:00.000Z');
const HOUR = 3600_000;
const at = (ms: number) => new Date(ms).toISOString();

function fakeClient(answers: unknown[]): OpsClient & { calls: number } {
  const client = {
    calls: 0,
    beta: { messages: { create: async () => {
      client.calls += 1;
      return { stop_reason: 'end_turn', usage: { input_tokens: 900, output_tokens: 80 },
        content: [{ type: 'text', text: JSON.stringify(answers.shift()) }] } as unknown as OpsResponse;
    } } },
  };
  return client as OpsClient & { calls: number };
}

const STANDARD: WorkRoute = { tier: 'standard', model: 'sonnet', effort: 'medium', reviewer: 'sonnet', lead_may_do: true, reason: 'triage standard' };
const sug = (s: Partial<Suggestion>): Suggestion => ({ task_class: 'feature', model: 'sonnet', effort: 'medium', confidence: 0.9, reason: 'r', ...s });
const NO_RISK = { risky: false, hits: [] as string[] };

async function setup() {
  const env = testEnv();
  const made = await createRequest(ctxOf(env, PARTNER), { ...FEATURE });
  await approveIfPending(ctxOf(env, OWNER), made.id);
  return { env, id: made.id };
}
type Env = Awaited<ReturnType<typeof setup>>['env'];
const requestRow = async (env: Env, id: number) => (await env.DB.prepare('SELECT * FROM requests WHERE id = ?').bind(id).first<Record<string, unknown>>())!;
/** Comparisons of other (fictional) requests: only the count matters here, so the requests foreign key is off while seeding. */
async function seedCompared(env: Env, n: number) {
  await env.DB.prepare('PRAGMA foreign_keys = OFF').run();
  for (let i = 0; i < n; i += 1) {
    await env.DB.prepare(
      `INSERT INTO model_router_decisions (request_id, mode, floor_model, floor_effort, suggested_model, suggested_effort, rec_model, rec_effort, actual_model, actual_effort, decided_at)
       VALUES (?, 'shadow', 'haiku', 'low', 'sonnet', 'medium', 'sonnet', 'medium', 'sonnet', 'medium', ?)`,
    ).bind(10_000 + i, at(NOW - HOUR)).run();
  }
  await env.DB.prepare('PRAGMA foreign_keys = ON').run();
}
async function storeTriage(env: Env, id: number, s: Suggestion) {
  await env.DB.prepare(
    `INSERT INTO model_router_triage (request_id, state, task_class, model, effort, confidence, reason, created_at) VALUES (?, 'ok', ?, ?, ?, ?, ?, ?)`,
  ).bind(id, s.task_class, s.model, s.effort, s.confidence, s.reason, at(NOW - HOUR)).run();
}

describe('risk floor (deterministic, never lowered by Haiku)', () => {
  it('flags money, auth, migration, data deletion and prod ops in the title, with or without diacritics', () => {
    for (const title of ['Sửa luồng hoàn tiền khi thanh toán lỗi', 'Dang nhap bang OTP', 'Thêm migration cho bảng đơn', 'Xoá dữ liệu khách hàng cũ', 'Rollback bản production lỗi']) {
      expect(riskOf({ title, rule_tier: 'standard' }).risky, title).toBe(true);
    }
    expect(riskOf({ title: 'Đổi nhãn nút Lưu thành Ghi', rule_tier: 'light' })).toEqual(NO_RISK);
  });
  it('reads the description always (RT-1624), the pre-review risks only when it called the work hard or never read it', () => {
    const base = { title: 'Thêm cột ngày tạo', description: 'Ghi chú: màn hình thanh toán dùng chung bảng này.', rule_tier: 'standard' as const };
    expect(riskOf({ ...base, triage_tier: 'standard' }).risky).toBe(true);
    const risks = { title: 'Thêm cột ngày tạo', risks: 'Đụng tới thanh toán', rule_tier: 'standard' as const };
    expect(riskOf({ ...risks, triage_tier: 'standard' }).risky).toBe(false);
    expect(riskOf({ ...risks, triage_tier: 'hard' }).risky).toBe(true);
    expect(riskOf(risks).risky).toBe(true);
  });
  it('flags risky scope paths, a critical rule tier, a severe incident and a compliance violation', () => {
    expect(riskOf({ title: 'Sửa danh sách', paths: ['migrations/0144_x.sql'], rule_tier: 'standard' }).risky).toBe(true);
    expect(riskOf({ title: 'Sửa danh sách', rule_tier: 'critical' }).risky).toBe(true);
    expect(riskOf({ title: 'Sửa danh sách', type: 'incident', severity: 'blocker', rule_tier: 'hard' }).risky).toBe(true);
    expect(riskOf({ title: 'Sửa danh sách', compliance: 'violation', rule_tier: 'hard' }).risky).toBe(true);
  });
});

describe('recommendation: Haiku inside the floor', () => {
  it('risky work is opus/xhigh with an Opus reviewer whatever Haiku says', () => {
    const risk = { risky: true, hits: ['money:title:thanh toan'] };
    const rec = recommend(STANDARD, floorOf(STANDARD, false, true), risk, sug({ model: 'haiku', effort: 'low', confidence: 0.95 }));
    expect(rec).toMatchObject({ model: 'opus', effort: 'xhigh', risky: true, clamped: true });
    expect(applyRecommendation(STANDARD, rec)).toMatchObject({ tier: 'hard', model: 'opus', effort: 'xhigh', reviewer: 'opus', lead_may_do: false });
  });
  it('downgrades only where the floor is open', () => {
    const open = recommend(STANDARD, floorOf(STANDARD, false, false), NO_RISK, sug({ model: 'haiku', effort: 'low' }));
    expect(open).toMatchObject({ model: 'haiku', effort: 'low', clamped: false });
    const locked = recommend(STANDARD, floorOf(STANDARD, true, false), NO_RISK, sug({ model: 'haiku', effort: 'low' }));
    expect(locked).toMatchObject({ model: 'sonnet', effort: 'medium', clamped: true });
  });
  it('low confidence escalates one tier: the model, or the effort once at Opus', () => {
    const floor = floorOf(STANDARD, false, false);
    expect(recommend(STANDARD, floor, NO_RISK, sug({ model: 'haiku', effort: 'low', confidence: 0.4 }))).toMatchObject({ model: 'sonnet', effort: 'low', escalated: true });
    expect(recommend(STANDARD, floor, NO_RISK, sug({ model: 'opus', effort: 'medium', confidence: 0.3 }))).toMatchObject({ model: 'opus', effort: 'high', escalated: true });
    expect(recommend(STANDARD, floor, NO_RISK, sug({ model: 'sonnet', effort: 'medium', confidence: 0.8 }))).toMatchObject({ escalated: false });
  });
  it('Haiku never runs high effort, and no reading means the rule route clamped to the floor', () => {
    expect(recommend(STANDARD, floorOf(STANDARD, false, false), NO_RISK, sug({ model: 'haiku', effort: 'high' }))).toMatchObject({ model: 'sonnet', effort: 'high' });
    expect(recommend(STANDARD, floorOf(STANDARD, false, false), NO_RISK, null)).toMatchObject({ model: 'sonnet', effort: 'medium' });
  });
});

describe('setting model_router', () => {
  it('defaults to shadow; an expired switch falls back to shadow', () => {
    expect(parseRouterSetting('', NOW).mode).toBe('shadow');
    expect(parseRouterSetting('{"mode":"on","until":"2026-11-01T00:00:00.000Z"}', NOW).mode).toBe('shadow');
    expect(parseRouterSetting('{"mode":"on","until":"2026-12-20T00:00:00.000Z"}', NOW).mode).toBe('on');
    expect(parseRouterSetting('{"mode":"off"}', NOW).mode).toBe('off');
  });
  it('refuses on before 50 compared requests, allows it after; owner or iMac AI only', async () => {
    const { env } = await setup();
    await expect(setModelRouter(ctxOf(env, OWNER), { mode: 'on' }, NOW)).rejects.toThrow(/50/);
    await expect(setModelRouter(ctxOf(env, PARTNER), { mode: 'shadow' }, NOW)).rejects.toThrow();
    await seedCompared(env, COMPARE_TARGET);
    const on = await setModelRouter(ctxOf(env, AGENT), { mode: 'on', days: 7 }, NOW);
    expect(on).toMatchObject({ mode: 'on', compared: COMPARE_TARGET, ready_to_switch: true });
    expect(on.until).toBe(at(NOW + 7 * 24 * HOUR));
    expect((await callTool(env, ctxOf(env, VIEWER), 'set_model_router', { mode: 'off' })).isError).toBe(true);
  });
});

describe('cron model_router: one Haiku reading per request', () => {
  it('stores the reading with the floor applied, records usage as triage, and never asks twice', async () => {
    const { env, id } = await setup();
    const client = fakeClient([{ task_class: 'feature', model: 'haiku', effort: 'low', confidence: 0.9, reason: 'small print change', est_hours: 1, slices: 1 }]);
    const first = await runModelRouter(env, NOW, client);
    expect(first).toMatchObject({ calls: 1, read: 1, failed: 0 });
    const row = await env.DB.prepare('SELECT * FROM model_router_triage WHERE request_id = ?').bind(id).first<Record<string, unknown>>();
    expect(row).toMatchObject({ state: 'ok', task_class: 'feature', model: 'haiku', effort: 'low', risky: 0, rec_model: 'haiku', rec_effort: 'low' });
    const usage = await env.DB.prepare("SELECT COUNT(*) AS n FROM ai_usage WHERE kind = 'triage'").first<{ n: number }>();
    expect(usage?.n).toBe(1);
    expect((await runModelRouter(env, NOW + HOUR, client)).calls).toBe(0);
    expect(client.calls).toBe(1);
  });
  it('stores an unusable answer as failed, and does nothing when off or without a key', async () => {
    const { env, id } = await setup();
    await setSetting(env, 'model_router', '{"mode":"off"}', at(NOW));
    expect(await runModelRouter(env, NOW, fakeClient([]))).toMatchObject({ skipped: 'off', calls: 0 });
    await setSetting(env, 'model_router', '{"mode":"shadow"}', at(NOW));
    expect(await runModelRouter(env, NOW, null)).toMatchObject({ skipped: 'no_key' });
    expect(await runModelRouter(env, NOW, fakeClient([{ nonsense: true }]))).toMatchObject({ calls: 1, failed: 1 });
    expect((await env.DB.prepare('SELECT state FROM model_router_triage WHERE request_id = ?').bind(id).first<{ state: string }>())?.state).toBe('failed');
  });
});

describe('hub dispatch hook (routeAndRecord)', () => {
  it('shadow records the comparison and applies nothing', async () => {
    const { env, id } = await setup();
    await storeTriage(env, id, sug({ model: 'haiku', effort: 'low' }));
    const rule = routeWork({ title: FEATURE.title, description: FEATURE.description, type: FEATURE.type, priority: FEATURE.priority });
    const chosen = await routeAndRecord(env, await requestRow(env, id), NOW);
    expect(chosen).toMatchObject({ model: rule.model, effort: rule.effort });
    const d = await env.DB.prepare('SELECT * FROM model_router_decisions WHERE request_id = ?').bind(id).first<Record<string, unknown>>();
    expect(d).toMatchObject({ mode: 'shadow', applied: 0, suggested_model: 'haiku', rec_model: 'haiku', rec_effort: 'low', actual_model: rule.model });
  });
  it('on applies the recommendation inside the floor; risky work goes to opus/xhigh', async () => {
    const { env, id } = await setup();
    await seedCompared(env, COMPARE_TARGET);
    await setModelRouter(ctxOf(env, OWNER), { mode: 'on' }, NOW);
    await storeTriage(env, id, sug({ model: 'haiku', effort: 'low' }));
    expect(await routeAndRecord(env, await requestRow(env, id), NOW)).toMatchObject({ model: 'haiku', effort: 'low' });
    expect((await env.DB.prepare('SELECT applied FROM model_router_decisions WHERE request_id = ?').bind(id).first<{ applied: number }>())?.applied).toBe(1);
    const risky = await createRequest(ctxOf(env, OWNER), { ...FEATURE, title: 'Sửa hoàn tiền khi thanh toán thẻ lỗi' });
    await storeTriage(env, risky.id, sug({ model: 'haiku', effort: 'low', confidence: 0.99 }));
    expect(await routeAndRecord(env, await requestRow(env, risky.id), NOW)).toMatchObject({ model: 'opus', effort: 'xhigh', reviewer: 'opus', lead_may_do: false });
  });
});

describe('cost per completed task (ledger)', () => {
  it('keeps task class, tokens, reopens and the acceptance state; a failed acceptance is not first-accepted', async () => {
    const { env, id } = await setup();
    await storeTriage(env, id, sug({ task_class: 'ui' }));
    const route = routeWork({ title: FEATURE.title });
    await openOutcome(env, { request_id: id, project_id: 'pad-order', account: 'account-1', session: 'lead', route }, NOW - 10 * HOUR);
    await env.DB.prepare("INSERT INTO ai_session_requests (session_id, request_id, account, created_at) VALUES ('s1', ?, 'account-1', ?)").bind(id, at(NOW - 9 * HOUR)).run();
    await env.DB.prepare(
      `INSERT INTO ai_session_usage (session_id, day, slot, model, machine, input_tokens, cache_read, output_tokens, list_cost_usd, received_at)
       VALUES ('s1', '2026-11-28', 0, 'claude-sonnet-5-5', 'cloud', 1000, 4000, 500, 0.9, ?)`,
    ).bind(at(NOW - 9 * HOUR)).run();
    await settleOutcome(env, id, 'delivered', NOW - 8 * HOUR);
    await env.DB.prepare("INSERT INTO accept_checks (request_id, delivered_at, state, created_at) VALUES (?, ?, 'fail', ?)").bind(id, at(NOW - 8 * HOUR), at(NOW - 8 * HOUR)).run();
    await env.DB.prepare("INSERT INTO events (request_id, actor, actor_kind, kind, detail, created_at) VALUES (?, 'Owner', 'owner', 'action:reopen', '', ?)").bind(id, at(NOW - 2 * HOUR)).run();
    await refreshOutcomes(env, NOW);
    const row = await env.DB.prepare('SELECT * FROM dispatch_outcomes WHERE request_id = ?').bind(id).first<Record<string, unknown>>();
    expect(row).toMatchObject({ task_class: 'ui', tokens: 5500, reopens: 1, accept_state: 'fail', rework: 1 });
    expect(isFirstAccepted({ outcome: 'delivered', rework: 0, failed_rounds: 0, accept_state: 'fail' })).toBe(false);
    expect(isFirstAccepted({ outcome: 'delivered', rework: 0, failed_rounds: 0, accept_state: 'pass' })).toBe(true);
    const report = await modelRouterReport(env, { days: 30 }, NOW);
    expect(report.by_class.find((c) => c.task_class === 'ui')).toMatchObject({ handovers: 1, first_accepted: 0, tokens: 5500, reopens: 1 });
    const viaMcp = await callTool(env, ctxOf(env, AGENT), 'get_model_router_report', {});
    expect(viaMcp.isError).toBeFalsy();
    expect((await callTool(env, ctxOf(env, PARTNER), 'get_model_router_report', {})).isError).toBe(true);
  });
  it('the bandit weighs ledger rows of the same task class higher, and is unchanged without one', () => {
    const ctx = { project_id: 'pad-order', req_type: 'feature', pre_tier: 'standard', module: 'src/services' };
    const row = { project_id: 'pad-order', req_type: 'feature', pre_tier: 'standard', module: 'src/services' };
    expect(relevance(row, ctx)).toBe(1);
    expect(relevance({ ...row, task_class: 'ui' }, { ...ctx, task_class: 'ui' })).toBe(1);
    expect(relevance({ ...row, task_class: 'ui' }, { ...ctx, task_class: 'money' })).toBeLessThan(1);
    expect(relevance({ ...row, task_class: 'ui' }, ctx)).toBe(1);
  });
});

describe('iMac watcher sees the route (staff only)', () => {
  it('list_requests carries model_route for the AI, never for a partner', async () => {
    const { env, id } = await setup();
    await runModelRouter(env, NOW, fakeClient([{ task_class: 'feature', model: 'sonnet', effort: 'medium', confidence: 0.9, reason: 'r', est_hours: 1, slices: 1 }]));
    const parse = (r: { content: Array<{ text?: string }> }) => JSON.parse(r.content[0]!.text!) as Array<Record<string, unknown>>;
    const mine = parse(await callTool(env, ctxOf(env, AGENT), 'list_requests', {})).find((r) => r.id === id);
    expect(mine?.model_route).toMatchObject({ model: 'sonnet', effort: 'medium', applied: false });
    const theirs = parse(await callTool(env, ctxOf(env, PARTNER), 'list_requests', {})).find((r) => r.id === id);
    expect(theirs && 'model_route' in theirs).toBe(false);
  });
});
