import { describe, expect, it } from 'vitest';
import { callTool } from '../src/mcp/tools';
import { pickByContext } from '../src/services/batches';
import { DISPATCH_NOTE, candidates, type Candidate } from '../src/services/cloudDispatch';
import { TUNING_KEY } from '../src/services/dispatchTuning';
import { setSetting } from '../src/services/settings';
import { createRequest } from '../src/services/requests';
import { buildHistory, computePerformance, type PerfEventRow, type PerfRequestRow } from '../src/services/performanceCalc';
import { AGENT, FEATURE, OWNER, PARTNER, ctxOf, testEnv, approveIfPending } from './d1';

const cand = (id: number, toolchain: string, hours: number | null = null): Candidate => ({
  id, status: 'approved', project_id: 'p', project_name: 'P', github: 'o/p', title: `r${id}`, busy: 0,
  waiting_blocked_by: null, toolchain, estimate_hours: hours,
});

describe('batch by shared context (RT-1047, M3)', () => {
  it('prefers a request in the same module over an earlier one elsewhere', () => {
    const scopes = new Map([[1, ['src/a/x.ts']], [2, ['web/b/y.ts']], [3, ['src/a/z.ts']]]);
    const picked = pickByContext([cand(1, ''), cand(2, ''), cand(3, '')], scopes, 2, 1000, 30);
    expect(picked.map((c) => c.id)).toEqual([1, 3]);
  });

  it('prefers the same toolchain when no module is shared', () => {
    const picked = pickByContext([cand(1, 'node'), cand(2, 'dotnet'), cand(3, 'node')], new Map(), 2, 1000, 30);
    expect(picked.map((c) => c.id)).toEqual([1, 3]);
  });

  it('never goes over one session\'s effort, but a big request still leads alone', () => {
    const pool = [cand(1, 'node', 1), cand(2, 'node', 1), cand(3, 'node', 0.25)];
    // 60 + 60 > 90: the second does not fit; the 15-minute third does.
    expect(pickByContext(pool, new Map(), 3, 90, 30).map((c) => c.id)).toEqual([1, 3]);
    expect(pickByContext([cand(9, 'node', 5)], new Map(), 3, 90, 30).map((c) => c.id)).toEqual([9]);
  });

  it('keeps the no-conflict rule (overlapping scopes never share a batch)', () => {
    const scopes = new Map([[1, ['src/a/x.ts']], [2, ['src/a/x.ts']]]);
    expect(pickByContext([cand(1, 'node'), cand(2, 'node')], scopes, 2, 1000, 30).map((c) => c.id)).toEqual([1]);
  });
});

describe('priority rises with age (RT-1047, M2)', () => {
  it('an old ordinary request goes before a new urgent one; the knob 0 turns it off', async () => {
    const env = testEnv({} as never);
    await env.DB.prepare("UPDATE projects SET github = 'example-org/acme-pad-order' WHERE id = 'pad-order'").run();
    const old = await createRequest(ctxOf(env, PARTNER), { ...FEATURE, priority: 'normal', title: 'Việc thường đã cũ' });
    const fresh = await createRequest(ctxOf(env, PARTNER), { ...FEATURE, priority: 'urgent', title: 'Việc khẩn mới' });
    await approveIfPending(ctxOf(env, OWNER), old.id);
    await approveIfPending(ctxOf(env, OWNER), fresh.id);
    const now = Date.now();
    // The aged rule (work waiting longer than aged_minutes goes first) is moved out of the way to see the boost alone.
    const tune = (extra: object) => setSetting(env, TUNING_KEY, JSON.stringify({ aged_minutes: 10_080, ...extra }), new Date().toISOString());
    await tune({});
    await env.DB.prepare('UPDATE requests SET decided_at = ? WHERE id = ?').bind(new Date(now - 13 * 3_600_000).toISOString(), old.id).run();
    await env.DB.prepare('UPDATE requests SET decided_at = ? WHERE id = ?').bind(new Date(now).toISOString(), fresh.id).run();
    expect((await candidates(env, now, 'pad-order')).map((c) => c.id)).toEqual([old.id, fresh.id]);
    // Within one step (and under the aged threshold) the urgent one still wins.
    await env.DB.prepare('UPDATE requests SET decided_at = ? WHERE id = ?').bind(new Date(now - 30 * 60_000).toISOString(), old.id).run();
    expect((await candidates(env, now, 'pad-order')).map((c) => c.id)).toEqual([fresh.id, old.id]);
    // The factor is a runtime setting: 0 turns the boost off even for the 13-hour-old request.
    await env.DB.prepare('UPDATE requests SET decided_at = ? WHERE id = ?').bind(new Date(now - 13 * 3_600_000).toISOString(), old.id).run();
    await tune({ priority_age_boost_minutes: 0 });
    expect((await candidates(env, now, 'pad-order')).map((c) => c.id)).toEqual([fresh.id, old.id]);
  });
});

describe('wait held by a session is told apart from a real schedule (RT-1047, M2)', () => {
  const T = Date.parse('2026-11-20T00:00:00Z');
  const at = (h: number): string => new Date(T + h * 3_600_000).toISOString();
  const row = { id: 1, created_at: at(0), type: 'feature', status: 'in_progress', planned_date: null, desired_date: null } as unknown as PerfRequestRow;
  const events: PerfEventRow[] = [
    { request_id: 1, kind: 'waiting', detail: `Đã đặt lịch: ${DISPATCH_NOTE}`, created_at: at(1) },
    { request_id: 1, kind: 'resumed', detail: 'Tiếp tục xử lý', created_at: at(3) },
    { request_id: 1, kind: 'waiting', detail: 'Đã đặt lịch: chạy lại sau đêm', created_at: at(3) },
    { request_id: 1, kind: 'resumed', detail: 'Tiếp tục xử lý', created_at: at(8) },
  ];
  it('counts the 2 h a session held it as session, the 5 h appointment as scheduled', () => {
    const h = buildHistory(row, events, T + 10 * 3_600_000);
    expect(h.waits.map((w) => [w.on, Boolean(w.held)])).toEqual([['scheduled', true], ['scheduled', false]]);
    const f = computePerformance({ requests: [row], events, logs: [], start: T, end: T + 24 * 3_600_000, now: T + 10 * 3_600_000, billing: false });
    expect(f.waiting.session.hours).toBeCloseTo(2);
    expect(f.waiting.scheduled.hours).toBeCloseTo(5);
  });
});

describe('get_performance over MCP (RT-1047)', () => {
  it('returns the report with the session wait split for staff, refuses a partner', async () => {
    const env = testEnv();
    const out = await callTool(env, ctxOf(env, AGENT), 'get_performance', {});
    expect(out.isError).toBeFalsy();
    const body = JSON.parse((out.content[0] as { text: string }).text) as Record<string, unknown>;
    expect(JSON.stringify(body)).toContain('session');
    expect(await callTool(env, ctxOf(env, PARTNER), 'get_performance', {})).toMatchObject({ isError: true });
  });
});
