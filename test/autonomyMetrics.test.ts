import { readFileSync } from 'node:fs';
import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';
import { AppError, type Env } from '../src/env';
import { TOOLS, callTool } from '../src/mcp/tools';
import { api } from '../src/routes/api';
import { isoWeekLabel } from '../src/services/autonomyCalc';
import { autonomyMetrics, recentFlow } from '../src/services/autonomyMetrics';
import { AGENT, OWNER, PARTNER, ctxOf, testEnv } from './d1';

type Raw = { exec: (sql: string) => void };
const raw = (env: Env): Raw => (env.DB as unknown as { raw: Raw }).raw;
// Wednesday 2026-11-25 12:00 Vietnam time. Vietnam weeks start Monday 00:00 (= Sunday 17:00 UTC):
// W48 = 2026-11-22T17:00Z .. 2026-11-29T17:00Z, W47 = 2026-11-15T17:00Z .. 2026-11-22T17:00Z, W46 before it.
const NOW = Date.parse('2026-11-25T05:00:00Z');
const AI = 'Trợ lý AI (nghiệm thu)';

let nextEvent = 1;
function request(env: Env, id: number, project: string, type: string, priority: string, created: string, updated: string): void {
  raw(env).exec(`INSERT INTO requests (id, project_id, type, title, priority, description, status, requester_email, requester_name, created_at, updated_at)
    VALUES (${id}, '${project}', '${type}', 'Việc ${id}', '${priority}', 'Mô tả việc ${id} đủ dài để hợp lệ.', 'accepted', 'x', 'x', '${created}', '${updated}')`);
}
function event(env: Env, id: number, kind: string, at: string, actor = 'Chủ dự án', detail = ''): void {
  raw(env).exec(`INSERT INTO events (id, request_id, actor, actor_kind, kind, detail, created_at)
    VALUES (${nextEvent++}, ${id}, '${actor}', 'owner', '${kind}', '${detail}', '${at}')`);
}

function seeded(): Env {
  const env = testEnv({ ENVIRONMENT: 'dev', DEV_USER_EMAIL: 'owner@example.com', OWNER_EMAILS: 'owner@example.com' });
  raw(env).exec(`INSERT INTO projects (id, name, org, description, repo_path, cost_project_id, active, sort, created_at) VALUES
    ('p1', 'P1', 'sr', '', '', NULL, 1, 1, '2026-11-01T00:00:00.000Z'), ('p2', 'P2', 'sr', '', '', NULL, 1, 2, '2026-11-01T00:00:00.000Z')`);
  // R1: incident, delivered 10 h after creation, accepted by the owner 24 h after creation.
  request(env, 1, 'p1', 'bug', 'high', '2026-11-16T00:00:00Z', '2026-11-17T00:00:00Z');
  event(env, 1, 'action:deliver', '2026-11-16T10:00:00Z');
  event(env, 1, 'action:accept', '2026-11-17T00:00:00Z');
  // R2: urgent incident, delivered at +4 h, sent back by the AI check, delivered again, accepted by the AI check at +9 h.
  request(env, 2, 'p1', 'bug', 'urgent', '2026-11-17T00:00:00Z', '2026-11-17T09:00:00Z');
  event(env, 2, 'action:deliver', '2026-11-17T04:00:00Z');
  event(env, 2, 'action:reopen', '2026-11-17T05:00:00Z', AI);
  event(env, 2, 'action:deliver', '2026-11-17T08:00:00Z');
  event(env, 2, 'action:accept', '2026-11-17T09:00:00Z', AI);
  // R3 (p2): waited 6 h on the owner, accepted 72 h after creation.
  request(env, 3, 'p2', 'feature', 'normal', '2026-11-16T00:00:00Z', '2026-11-19T00:00:00Z');
  event(env, 3, 'waiting', '2026-11-16T12:00:00Z', 'AI', 'Chờ chủ dự án: cần chốt phạm vi');
  event(env, 3, 'resumed', '2026-11-16T18:00:00Z');
  event(env, 3, 'action:deliver', '2026-11-18T00:00:00Z');
  event(env, 3, 'action:accept', '2026-11-19T00:00:00Z');
  // R4: accepted exactly at Monday 00:00 Vietnam time, so it belongs to W48, not W47.
  request(env, 4, 'p1', 'feature', 'normal', '2026-11-20T00:00:00Z', '2026-11-22T17:00:00Z');
  event(env, 4, 'action:deliver', '2026-11-22T16:00:00Z');
  event(env, 4, 'action:accept', '2026-11-22T17:00:00.000Z');
  // R5: accepted one second earlier, so it belongs to W47.
  request(env, 5, 'p1', 'feature', 'normal', '2026-11-21T16:59:59Z', '2026-11-22T16:59:59Z');
  event(env, 5, 'action:deliver', '2026-11-22T00:00:00Z');
  event(env, 5, 'action:accept', '2026-11-22T16:59:59Z');
  raw(env).exec(`INSERT INTO work_logs (request_id, project_id, month, kind, description, amount_vnd, created_by, created_at) VALUES
    (1, 'p1', '2026-11', 'ai', 'x', 50000, 'a', '2026-11-18T00:00:00Z'), (3, 'p2', '2026-11', 'ai', 'x', 20000, 'a', '2026-11-19T00:00:00Z'),
    (3, 'p2', '2026-11', 'labor', 'x', 99999, 'a', '2026-11-19T00:00:00Z')`);
  raw(env).exec(`INSERT INTO ai_usage (kind, model, cost_usd, created_at) VALUES ('triage', 'm', 0.5, '2026-11-18T00:00:00Z')`);
  return env;
}

const DIRECT = 'Đang xử lý → Hoàn tất (đã tự kiểm tra)';
const HANDOVER = 'Đang xử lý → Đã bàn giao, chờ nghiệm thu';

/** The production shapes: deliveries that close the request themselves, a delivery only known by delivered_at, a reopen. */
function seededReal(): Env {
  const env = seeded();
  // R7: one delivery that moves straight to Hoàn tất (no action:accept at all).
  request(env, 7, 'p1', 'feature', 'normal', '2026-11-18T00:00:00.000Z', '2026-11-18T06:00:00.000Z');
  event(env, 7, 'action:deliver', '2026-11-18T06:00:00.000Z', 'Phiên AI', DIRECT);
  // R8: incident with no deliver event, only requests.delivered_at (5 h after creation).
  request(env, 8, 'p2', 'bug', 'high', '2026-11-19T00:00:00.000Z', '2026-11-19T05:00:00.000Z');
  raw(env).exec("UPDATE requests SET status = 'delivered', delivered_at = '2026-11-19T05:00:00.000Z' WHERE id = 8");
  // R9: handed over, reopened by a person, then delivered straight to Hoàn tất (22 h lead time).
  request(env, 9, 'p1', 'feature', 'normal', '2026-11-18T12:00:00.000Z', '2026-11-19T10:00:00.000Z');
  event(env, 9, 'action:deliver', '2026-11-19T00:00:00.000Z', 'Phiên AI', HANDOVER);
  event(env, 9, 'action:reopen', '2026-11-19T02:00:00.000Z');
  event(env, 9, 'action:deliver', '2026-11-19T10:00:00.000Z', 'Phiên AI', DIRECT);
  // R10: closed by its delivery, then reopened: not closed at the end, but the delivery still counts.
  request(env, 10, 'p1', 'feature', 'normal', '2026-11-18T00:00:00.000Z', '2026-11-20T00:00:00.000Z');
  event(env, 10, 'action:deliver', '2026-11-19T00:00:00.000Z', 'Phiên AI', DIRECT);
  event(env, 10, 'action:reopen', '2026-11-20T00:00:00.000Z');
  // R11: handed over, then closed by confirmDelivery's self_check; R12: a self_check that only asks the partner, still delivered.
  request(env, 11, 'p1', 'feature', 'normal', '2026-11-18T00:00:00.000Z', '2026-11-20T12:00:00.000Z');
  event(env, 11, 'action:deliver', '2026-11-20T00:00:00.000Z', 'Phiên AI', HANDOVER);
  event(env, 11, 'self_check', '2026-11-20T12:00:00.000Z', 'Phiên AI', 'Đã bàn giao, chờ nghiệm thu → Hoàn tất (đã tự kiểm tra)');
  request(env, 12, 'p2', 'feature', 'normal', '2026-11-18T00:00:00.000Z', '2026-11-20T12:00:00.000Z');
  event(env, 12, 'action:deliver', '2026-11-20T00:00:00.000Z', 'Phiên AI', HANDOVER);
  event(env, 12, 'self_check', '2026-11-20T12:00:00.000Z', 'Phiên AI', 'Cần đối tác kiểm tra');
  return env;
}

const FROM = '2026-11-15T17:00:00.000Z';
const TO = '2026-11-22T17:00:00.000Z';
/** The fenced SQL blocks of docs/METRICS.md, in order, with the week bounds filled in. */
function docSql(): string[] {
  // Only the autonomy section: later sections of the same doc (AI growth, RT-1407) carry SQL of their own.
  const full = readFileSync(new URL('../docs/METRICS.md', import.meta.url), 'utf8');
  const start = full.indexOf('## Definitions and SQL to reproduce one week');
  const doc = full.slice(start, full.indexOf('\n## ', start + 1));
  return [...doc.matchAll(/```sql\n([\s\S]*?)```/g)].map((m) => m[1]!.replaceAll(':from', `'${FROM}'`).replaceAll(':to', `'${TO}'`));
}
const all = (env: Env, sql: string): Record<string, number | null>[] =>
  (env.DB as unknown as { raw: { prepare: (s: string) => { all: () => Record<string, number | null>[] } } }).raw.prepare(sql).all();
const r2 = (v: number | null | undefined): number | null => (v === null || v === undefined ? null : Math.round(v * 100) / 100);

describe('autonomy metrics (RT-0505)', () => {
  it('labels ISO weeks', () => {
    expect(isoWeekLabel('2026-11-23')).toBe('2026-W48');
    expect(isoWeekLabel('2025-12-29')).toBe('2026-W01');
    expect(isoWeekLabel('2027-01-04')).toBe('2027-W01');
  });

  it('computes all six metrics for a week, overall and per project, with Monday 00:00 Vietnam time as the boundary', async () => {
    const report = await autonomyMetrics(ctxOf(seeded(), OWNER), { weeks: 3, now: NOW });
    expect(report.weeks.map((w) => w.week)).toEqual(['2026-W48', '2026-W47', '2026-W46']);
    expect(report.weeks[1]!.start).toBe('2026-11-15T17:00:00.000Z');
    expect(report.definitions).toHaveLength(6);
    const w47 = report.weeks[1]!;
    expect(w47.all).toEqual({
      mttr: { n: 2, mean_hours: 7, median_hours: 7 },
      rework: { closed: 4, reopened: 1, sent_back: 1, rate: 0.25 },
      waiting: {
        owner: { hours: 6, count: 1, mean_hours: 6 }, partner: { hours: 0, count: 0, mean_hours: null },
        hub: { hours: 0, count: 0, mean_hours: null }, scheduled: { hours: 0, count: 0, mean_hours: null },
      },
      lead_time: { n: 4, median_hours: 24, p90_hours: 72 },
      ai_cost: { closed: 4, ai_cost_vnd: 70000, per_completed_vnd: 17500, ai_usage_usd: 0.5, usd_per_completed: 0.125 },
      self_accept: { deliveries: 6, direct_complete: 0, ai_acceptor: 1, ai_accepted: 1, rate: 0.1667 },
    });
    expect(w47.byProject.p1).toEqual({
      mttr: { n: 2, mean_hours: 7, median_hours: 7 },
      rework: { closed: 3, reopened: 1, sent_back: 1, rate: 0.3333 },
      waiting: {
        owner: { hours: 0, count: 0, mean_hours: null }, partner: { hours: 0, count: 0, mean_hours: null },
        hub: { hours: 0, count: 0, mean_hours: null }, scheduled: { hours: 0, count: 0, mean_hours: null },
      },
      lead_time: { n: 3, median_hours: 24, p90_hours: 24 },
      ai_cost: { closed: 3, ai_cost_vnd: 50000, per_completed_vnd: 16667, ai_usage_usd: null, usd_per_completed: null },
      self_accept: { deliveries: 5, direct_complete: 0, ai_acceptor: 1, ai_accepted: 1, rate: 0.2 },
    });
    expect(w47.byProject.p2!.mttr).toEqual({ n: 0, mean_hours: null, median_hours: null });
    expect(w47.byProject.p2!.waiting.owner).toEqual({ hours: 6, count: 1, mean_hours: 6 });
    expect(w47.byProject.p2!.lead_time).toEqual({ n: 1, median_hours: 72, p90_hours: 72 });
    expect(w47.byProject.p2!.ai_cost.per_completed_vnd).toBe(20000);
    // Accepted exactly at Monday 00:00 → next week.
    const w48 = report.weeks[0]!.all;
    expect(w48.lead_time).toEqual({ n: 1, median_hours: 65, p90_hours: 65 });
    expect(w48.rework.closed).toBe(1);
    expect(w48.self_accept).toEqual({ deliveries: 0, direct_complete: 0, ai_acceptor: 0, ai_accepted: 0, rate: null });
  });

  it('returns empty weeks as nulls and zeros, and filters by project', async () => {
    const env = seeded();
    const w46 = (await autonomyMetrics(ctxOf(env, OWNER), { weeks: 3, now: NOW })).weeks[2]!.all;
    expect(w46.mttr).toEqual({ n: 0, mean_hours: null, median_hours: null });
    expect(w46.rework).toEqual({ closed: 0, reopened: 0, sent_back: 0, rate: null });
    expect(w46.lead_time).toEqual({ n: 0, median_hours: null, p90_hours: null });
    expect(w46.ai_cost.per_completed_vnd).toBeNull();
    const only = await autonomyMetrics(ctxOf(env, OWNER), { project: 'p2', weeks: 2, now: NOW });
    expect(only.project).toBe('p2');
    expect(Object.keys(only.weeks[1]!.byProject)).toEqual(['p2']);
    expect(only.weeks[1]!.all.lead_time.n).toBe(1);
    expect(only.weeks[1]!.all.ai_cost.ai_usage_usd).toBeNull();
  });

  it('counts a wait that is still open up to now (52 h from Monday 08:00 to Wednesday 12:00)', async () => {
    const env = seeded();
    request(env, 6, 'p2', 'feature', 'normal', '2026-11-23T00:00:00Z', '2026-11-23T01:00:00Z');
    event(env, 6, 'waiting', '2026-11-23T01:00:00Z', 'AI', 'Chờ bên yêu cầu: cần xác nhận');
    const w48 = (await autonomyMetrics(ctxOf(env, OWNER), { weeks: 1, now: NOW })).weeks[0]!.all;
    expect(w48.waiting.partner).toEqual({ hours: 52, count: 1, mean_hours: 52 });
  });

  it('serves the last 7 days for the Today page: waits by party, needs-info hours, p90 lead time, sent-back rate (RT-0862)', async () => {
    const env = seeded();
    request(env, 6, 'p2', 'feature', 'normal', '2026-11-23T00:00:00Z', '2026-11-23T01:00:00Z');
    event(env, 6, 'waiting', '2026-11-23T01:00:00Z', 'AI', 'Chờ bên yêu cầu: cần xác nhận');
    request(env, 7, 'p2', 'feature', 'normal', '2026-11-24T00:00:00Z', '2026-11-24T05:00:00Z');
    raw(env).exec(`UPDATE requests SET status = 'needs_info' WHERE id = 7`);
    event(env, 7, 'action:request_info', '2026-11-24T05:00:00Z');
    const flow = await recentFlow(ctxOf(env, OWNER), NOW);
    expect(flow).toMatchObject({ days: 7, start: '2026-11-18T05:00:00.000Z', end: '2026-11-25T05:00:00.000Z', needs_info_hours: 24 });
    expect(flow.metrics.waiting.partner.hours).toBe(52);
    expect(flow.metrics.lead_time.n).toBeGreaterThan(0);
    expect(flow.metrics.lead_time.p90_hours).not.toBeNull();
    expect(flow.metrics.rework.rate).not.toBeNull();
    await expect(recentFlow(ctxOf(env, PARTNER), NOW)).rejects.toMatchObject({ status: 403 });
  });

  it('is closed to partners, open to the owner and the agent', async () => {
    const env = seeded();
    await expect(autonomyMetrics(ctxOf(env, PARTNER), { now: NOW })).rejects.toMatchObject({ status: 403 });
    expect((await autonomyMetrics(ctxOf(env, AGENT), { now: NOW })).weeks).toHaveLength(8);
  });

  it('serves the same numbers over the API (owner only) and the MCP tool', async () => {
    const env = seeded();
    raw(env).exec(`INSERT INTO users (email, name, org, role, active, created_at) VALUES ('an@acme.example', 'An', 'acme', 'partner', 1, '2026-11-01T00:00:00Z')`);
    const app = new Hono<{ Bindings: Env }>();
    app.onError((error, c) => c.json({ code: String(error) }, error instanceof AppError ? (error.status as 403) : 500));
    app.route('/', api);
    const owner = await app.request('/metrics/autonomy?weeks=2', {}, env);
    expect(owner.status).toBe(200);
    const body = await owner.json() as { weeks: unknown[] };
    expect(body.weeks).toHaveLength(2);
    expect((await app.request('/metrics/autonomy', { headers: { 'X-Dev-User': 'an@acme.example' } }, env)).status).toBe(403);
    const flow = await app.request('/metrics/flow', {}, env);
    expect(flow.status).toBe(200);
    expect(await flow.json()).toMatchObject({ days: 7, metrics: { waiting: { hub: { hours: expect.any(Number) } } } });
    expect((await app.request('/metrics/flow', { headers: { 'X-Dev-User': 'an@acme.example' } }, env)).status).toBe(403);

    const direct = await autonomyMetrics(ctxOf(env, OWNER), { weeks: 2 });
    expect(body).toEqual(JSON.parse(JSON.stringify(direct)));
    expect(TOOLS.some((t) => t.name === 'autonomy_metrics')).toBe(true);
    const tool = await callTool(env, ctxOf(env, AGENT), 'autonomy_metrics', { weeks: 2 });
    const { hub_easy, ...parsed } = JSON.parse((tool.content[0] as { text: string }).text) as { weeks: unknown[]; hub_easy: unknown };
    expect(parsed).toEqual(JSON.parse(JSON.stringify(direct)));
    // RT-1512: the tool adds the hub's own share of deliveries over the last 7 days.
    expect(hub_easy).toMatchObject({ days: 7, delivered: expect.any(Number), hub_share_pct: expect.any(Number) });
  });

  it('counts deliveries that close the request themselves, reopens and the delivered_at fallback', async () => {
    const w = (await autonomyMetrics(ctxOf(seededReal(), OWNER), { weeks: 2, now: NOW })).weeks[1]!.all;
    expect(w.self_accept).toEqual({ deliveries: 13, direct_complete: 4, ai_acceptor: 1, ai_accepted: 5, rate: 0.3846 });
    // R1, R2, R3, R5 + R7 and R9 (closed by their delivery); R10 was reopened afterwards, R8 never closed.
    expect(w.rework).toEqual({ closed: 7, reopened: 2, sent_back: 1, rate: 0.2857 });
    expect(w.mttr).toEqual({ n: 3, mean_hours: 6.33, median_hours: 5 });
    expect(w.lead_time.n).toBe(7);
  });

  it.each([['the base seed', seeded], ['the production-shaped seed', seededReal]])('docs/METRICS.md SQL reproduces the service on %s', async (_name, build) => {
    const env = build();
    const w = (await autonomyMetrics(ctxOf(env, OWNER), { weeks: 2, now: NOW })).weeks[1]!.all;
    const sql = docSql();
    expect(sql).toHaveLength(6);
    const [mttr, rework, waiting, lead, cost, self] = sql.map((q) => all(env, q));
    expect({ n: mttr![0]!.n, mean_hours: r2(mttr![0]!.mean_hours) }).toEqual({ n: w.mttr.n, mean_hours: w.mttr.mean_hours });
    expect({ closed: rework![0]!.closed, reopened: rework![0]!.reopened ?? 0, sent_back: rework![0]!.sent_back ?? 0 })
      .toEqual({ closed: w.rework.closed, reopened: w.rework.reopened, sent_back: w.rework.sent_back });
    const owner = waiting!.find((r) => r.side === 'owner');
    expect({ hours: r2(owner?.hours) ?? 0, count: owner?.waits ?? 0 }).toEqual({ hours: w.waiting.owner.hours, count: w.waiting.owner.count });
    const hours = lead!.map((r) => r.hours as number);
    expect(hours).toHaveLength(w.lead_time.n);
    const mid = Math.floor(hours.length / 2);
    expect(r2(hours.length % 2 ? hours[mid]! : (hours[mid - 1]! + hours[mid]!) / 2)).toBe(w.lead_time.median_hours);
    expect(r2(hours[Math.ceil(0.9 * hours.length) - 1])).toBe(w.lead_time.p90_hours);
    expect({ closed: cost![0]!.closed, ai_cost_vnd: cost![0]!.ai_cost_vnd, ai_usage_usd: cost![0]!.ai_usage_usd })
      .toEqual({ closed: w.ai_cost.closed, ai_cost_vnd: w.ai_cost.ai_cost_vnd, ai_usage_usd: w.ai_cost.ai_usage_usd });
    const direct = self![0]!.direct_complete ?? 0;
    const viaAi = self![0]!.ai_acceptor ?? 0;
    expect({ deliveries: self![0]!.deliveries, direct_complete: direct, ai_acceptor: viaAi, ai_accepted: direct + viaAi })
      .toEqual({ deliveries: w.self_accept.deliveries, direct_complete: w.self_accept.direct_complete, ai_acceptor: w.self_accept.ai_acceptor, ai_accepted: w.self_accept.ai_accepted });
  });
});
