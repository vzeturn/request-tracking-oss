import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '../src/env';
import { callTool, TOOLS } from '../src/mcp/tools';
import { candidates, fireStandby, wakeGate } from '../src/services/cloudDispatch';
import { DispatchCoordinator, wakeOne } from '../src/services/dispatchCoordinator';
import { DEFAULT_TUNING, loadTuning, parseTuning, setDispatchTuning } from '../src/services/dispatchTuning';
import { createRequest } from '../src/services/requests';
import { setUnblocker } from '../src/services/unblocker';
import { act } from '../src/services/workflow';
import { recordDecision, summarize, wakeDecisions, type WakeDecision } from '../src/services/wakeDecisionLog';
import { AGENT, FEATURE, OWNER, PARTNER, ctxOf, testEnv } from './d1';

/** RT-1044 (ADR 0125): a lone ordinary request waits for company; urgent, unblocker and aged work wakes at once. */

const NOW = Date.now();
const H = 3600_000;
const ONE = { ROUTINE_FIRE_URL: 'https://api.test/fire-1', ROUTINE_FIRE_TOKEN: 'one', CLOUD_DISPATCH_TOKEN: 'dispatch-1' };

async function setup(over: Partial<Env> = ONE): Promise<Env> {
  const env = testEnv({ FILE_LINK_SECRET: 'test-secret', ...over } as never);
  await env.DB.prepare("UPDATE projects SET github = 'example-org/acme-pad-order' WHERE id = 'pad-order'").run();
  return env;
}
/** An approved request of pad-order (the owner files it, so it is born approved). */
async function approved(env: Env, priority = 'normal', title = 'Việc thường'): Promise<number> {
  const made = await createRequest(ctxOf(env, OWNER), { ...FEATURE, priority, title } as never);
  const row = await env.DB.prepare('SELECT status FROM requests WHERE id = ?').bind(made.id).first<{ status: string }>();
  if (row?.status === 'submitted') await act(ctxOf(env, OWNER), made.id, 'approve');
  return made.id;
}
function recorder() {
  const urls: string[] = [];
  const fetcher = (async (url: string) => { urls.push(url); return new Response('{}'); }) as unknown as typeof fetch;
  return { urls, fetcher };
}
const tune = (env: Env, input: Record<string, unknown>) => setDispatchTuning(ctxOf(env, OWNER), input);
const log = async (env: Env, limit = 20) => (await wakeDecisions(env, { limit })).decisions;

afterEach(() => vi.restoreAllMocks());

describe('wake threshold in the standby round', () => {
  it('holds a lone ordinary request and wakes once a second one waits', async () => {
    const env = await setup();
    await approved(env);
    const lone = recorder();
    expect(await fireStandby(env, NOW, lone.fetcher)).toBe('idle');
    expect(lone.urls).toEqual([]);
    await approved(env, 'normal', 'Việc thường thứ hai');
    const pair = recorder();
    expect(await fireStandby(env, NOW + 60_000, pair.fetcher)).toBe('fired');
    expect(pair.urls.length).toBeGreaterThan(0);
  });

  it('wakes for a lone urgent request', async () => {
    const env = await setup();
    await approved(env, 'urgent', 'Việc khẩn');
    const { urls, fetcher } = recorder();
    expect(await fireStandby(env, NOW, fetcher)).toBe('fired');
    expect(urls).toHaveLength(1);
  });

  it('wakes for a lone unblocker (Gỡ chặn), however low its priority', async () => {
    const env = await setup();
    const id = await approved(env, 'low', 'Cấp quyền ghi repo');
    const held = recorder();
    expect(await fireStandby(env, NOW, held.fetcher)).toBe('idle');
    await setUnblocker(ctxOf(env, OWNER), id, { unblocker: true });
    const { urls, fetcher } = recorder();
    expect(await fireStandby(env, NOW + 60_000, fetcher)).toBe('fired');
    expect(urls).toHaveLength(1);
  });

  it('wakes for a lone request that has waited past aged_minutes, so nothing starves', async () => {
    const env = await setup();
    const id = await approved(env);
    await env.DB.prepare('UPDATE requests SET decided_at = ? WHERE id = ?').bind(new Date(NOW - 2 * H).toISOString(), id).run();
    const { urls, fetcher } = recorder();
    expect(await fireStandby(env, NOW, fetcher)).toBe('fired');
    expect(urls).toHaveLength(1);
  });

  it('a request in progress with no start time still ages: from its approval, then its last update', async () => {
    const env = await setup();
    const a = await approved(env);
    const b = await approved(env, 'normal', 'Việc không có mốc');
    const old = new Date(NOW - 2 * H).toISOString();
    await env.DB.prepare("UPDATE requests SET status = 'in_progress', started_at = '', decided_at = ? WHERE id = ?").bind(old, a).run();
    await env.DB.prepare("UPDATE requests SET status = 'in_progress', started_at = '', decided_at = '', updated_at = ? WHERE id = ?").bind(old, b).run();
    const aged = (await candidates(env, NOW)).filter((c) => c.aged === 1).map((c) => c.id);
    expect(aged.sort()).toEqual([a, b].sort());
    const fresh = await setup();
    const c = await approved(fresh);
    await fresh.DB.prepare("UPDATE requests SET status = 'in_progress', started_at = '', decided_at = '' WHERE id = ?").bind(c).run();
    expect((await candidates(fresh, NOW)).find((x) => x.id === c)?.aged).toBe(0); // updated just now: not aged
  });

  it('honours a changed threshold, up and down, and 1 restores the old behaviour', async () => {
    const env = await setup();
    await approved(env);
    await approved(env, 'normal', 'Việc thứ hai');
    await tune(env, { min_queue_to_wake: 3 });
    expect((await loadTuning(env)).min_queue_to_wake).toBe(3);
    const three = recorder();
    expect(await fireStandby(env, NOW, three.fetcher)).toBe('idle');
    expect(three.urls).toEqual([]);
    await approved(env, 'normal', 'Việc thứ ba');
    expect(await fireStandby(env, NOW + 60_000, recorder().fetcher)).toBe('fired');
    const other = await setup();
    await approved(other);
    await tune(other, { min_queue_to_wake: 1 });
    expect(await fireStandby(other, NOW, recorder().fetcher)).toBe('fired');
  });
});

describe('wake threshold on an event wake', () => {
  it('holds a lone request (outcome held), wakes with company', async () => {
    const env = await setup();
    await approved(env);
    const lone = recorder();
    expect(await wakeOne(env, NOW, 'acme', [], lone.fetcher, 'pad-order')).toBe('held');
    expect(lone.urls).toEqual([]);
    await approved(env, 'normal', 'Việc thứ hai');
    const pair = recorder();
    expect(await wakeOne(env, NOW + 1000, 'acme', [], pair.fetcher, 'pad-order')).toBe('fired');
    expect(pair.urls).toEqual(['https://api.test/fire-1']);
  });

  it('wakes for a lone urgent request and for a lone unblocker', async () => {
    const urgent = await setup();
    await approved(urgent, 'urgent', 'Việc khẩn');
    const a = recorder();
    expect(await wakeOne(urgent, NOW, 'acme', [], a.fetcher, 'pad-order')).toBe('fired');
    const unblock = await setup();
    const id = await approved(unblock, 'low', 'Cấp quyền');
    await setUnblocker(ctxOf(unblock, OWNER), id, { unblocker: true });
    const b = recorder();
    expect(await wakeOne(unblock, NOW, 'acme', [], b.fetcher, 'pad-order')).toBe('fired');
    expect(a.urls.length + b.urls.length).toBe(2);
  });

  it('the coordinator reports a held event as below_threshold, never as no_room', async () => {
    const env = await setup();
    const id = await approved(env);
    await env.DB.prepare("INSERT INTO settings (key, value, updated_at) VALUES ('standby_fired_at', ?, ?)").bind(new Date(NOW - 60_000).toISOString(), new Date(NOW).toISOString()).run();
    const storage = { get: async () => undefined, put: async () => undefined, delete: async () => true, list: async () => new Map() };
    const coordinator = new DispatchCoordinator({ storage } as unknown as DurableObjectState, env, { fetcher: recorder().fetcher, now: () => NOW });
    expect(await coordinator.sessionFor({ requestId: id, projectId: 'pad-order', org: 'acme', busy: 0 }, NOW)).toBe('below_threshold');
  });
});

describe('wakeGate (pure)', () => {
  const c = (over: Record<string, unknown> = {}) => ({ id: 1, status: 'approved', project_id: 'p', project_name: 'p', github: 'g', title: 't', busy: 0, waiting_blocked_by: null, toolchain: '', ...over });
  it('opens on the count, urgent, unblocker or aged, and says which', () => {
    expect(wakeGate([], 2)).toMatchObject({ open: false, reason: 'no_work' });
    expect(wakeGate([c()], 2)).toMatchObject({ open: false, reason: 'below_threshold', count: 1 });
    expect(wakeGate([c(), c()], 2)).toMatchObject({ open: true, reason: 'queue' });
    expect(wakeGate([c({ urgent: 1 })], 2)).toMatchObject({ open: true, reason: 'urgent', urgent: 1 });
    expect(wakeGate([c({ unblocker: 1 })], 2)).toMatchObject({ open: true, reason: 'unblocker' });
    expect(wakeGate([c({ aged: 1 })], 2)).toMatchObject({ open: true, reason: 'aged' });
    expect(wakeGate([c()], 1)).toMatchObject({ open: true, reason: 'queue' });
  });
});

describe('tuning field and MCP schema', () => {
  it('defaults to 2, keeps 1..20 and falls back on anything else', () => {
    expect(DEFAULT_TUNING.min_queue_to_wake).toBe(2);
    expect(parseTuning(JSON.stringify({ min_queue_to_wake: 5 })).min_queue_to_wake).toBe(5);
    expect(parseTuning(JSON.stringify({ min_queue_to_wake: 0 })).min_queue_to_wake).toBe(2);
    expect(parseTuning(JSON.stringify({ min_queue_to_wake: 21 })).min_queue_to_wake).toBe(2);
    expect(parseTuning(JSON.stringify({ reserve_pct: 0, reset_soon_minutes: 30, decision_log_keep: 50, week_reset_soon_hours: 12 })))
      .toMatchObject({ reserve_pct: 0, reset_soon_minutes: 30, decision_log_keep: 50, week_reset_soon_hours: 12 });
    expect(parseTuning(JSON.stringify({ reserve_pct: 51, decision_log_keep: 5 }))).toMatchObject({ reserve_pct: 10, decision_log_keep: 200 });
  });

  it('set_dispatch_tuning lists every RT-1044 field in its schema and description, and sets and resets them', async () => {
    const tool = TOOLS.find((t) => t.name === 'set_dispatch_tuning');
    const properties = (tool?.inputSchema as { properties: Record<string, Record<string, unknown>> }).properties;
    for (const field of ['min_queue_to_wake', 'reset_soon_minutes', 'week_reset_soon_hours', 'reserve_pct', 'decision_log_keep']) {
      expect(properties[field], field).toBeDefined();
      expect(tool?.description, field).toContain(field);
    }
    expect(properties.min_queue_to_wake).toMatchObject({ minimum: 1, maximum: 20 });
    const env = testEnv();
    const ctx = ctxOf(env, AGENT);
    expect(await callTool(env, ctx, 'set_dispatch_tuning', { min_queue_to_wake: 4, reserve_pct: 20 })).not.toHaveProperty('isError');
    expect(await loadTuning(env)).toMatchObject({ min_queue_to_wake: 4, reserve_pct: 20 });
    expect(await callTool(env, ctx, 'set_dispatch_tuning', { min_queue_to_wake: 0 })).toMatchObject({ isError: true });
    expect(await callTool(env, ctx, 'set_dispatch_tuning', { min_queue_to_wake: 21 })).toMatchObject({ isError: true });
    await callTool(env, ctx, 'set_dispatch_tuning', { min_queue_to_wake: null, reserve_pct: null });
    expect(await loadTuning(env)).toMatchObject({ min_queue_to_wake: 2, reserve_pct: 10 });
  });
});

describe('wake decision log (L2)', () => {
  it('records a no-wake round with the queue, the outcome and each account\'s reason', async () => {
    const env = await setup({ ...ONE, ROUTINE_FIRE_URL_2: 'https://api.test/fire-2', ROUTINE_FIRE_TOKEN_2: 'two', CLOUD_DISPATCH_TOKEN_2: 'dispatch-2' } as never);
    await approved(env);
    await env.DB.prepare('INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)').bind('standby_cooldown_account-2', new Date(NOW + H).toISOString(), new Date(NOW).toISOString()).run();
    expect(await fireStandby(env, NOW, recorder().fetcher)).toBe('idle');
    const [round] = await log(env);
    expect(round).toMatchObject({ source: 'round', queue: 1, outcome: 'idle', reason: 'below_threshold' });
    const byAccount = Object.fromEntries(round.accounts.map((a) => [a.account, a]));
    expect(byAccount['account-2']).toMatchObject({ excluded: 'cooldown', score: null });
    expect(byAccount['account-1']).toMatchObject({ excluded: 'below_threshold', queue: 1, woke: 0 });
    expect(typeof byAccount['account-1'].score).toBe('number');
  });

  it('records a wake with the score and how many sessions it woke, for rounds and events', async () => {
    const env = await setup();
    await approved(env, 'urgent', 'Việc khẩn');
    expect(await fireStandby(env, NOW, recorder().fetcher)).toBe('fired');
    const [round] = await log(env);
    expect(round).toMatchObject({ source: 'round', outcome: 'fired', reason: 'woke', queue: 1, urgent: 1 });
    expect(round.accounts.find((a) => a.account === 'account-1')).toMatchObject({ woke: 1, queue: 1 });
    expect(round.accounts.find((a) => a.account === 'account-1')?.excluded).toBeUndefined();
    const event = await setup();
    await approved(event, 'urgent', 'Việc khẩn');
    expect(await wakeOne(event, NOW, 'acme', [], recorder().fetcher, 'pad-order', 1)).toBe('fired');
    expect((await log(event))[0]).toMatchObject({ source: 'event', project: 'pad-order', request: 1, outcome: 'fired', queue: 1 });
  });

  it('records the real queue size even when every account stops at fires_spent', async () => {
    const env = await setup({ ...ONE, ROUTINE_FIRES: '0' } as never);
    await approved(env);
    await approved(env, 'urgent', 'Việc khẩn');
    expect(await wakeOne(env, NOW, 'acme', [], recorder().fetcher, 'pad-order')).toBe('idle');
    const [event] = await log(env);
    expect(event).toMatchObject({ queue: 2, urgent: 1, unblocker: 0, reason: 'no_target' });
    expect(event.accounts[0]).toMatchObject({ account: 'account-1', excluded: 'fires_spent' });
  });

  it('records a held event wake and a lane mismatch', async () => {
    const env = await setup();
    await approved(env);
    expect(await wakeOne(env, NOW, 'acme', [], recorder().fetcher, 'pad-order')).toBe('held');
    expect((await log(env))[0]).toMatchObject({ source: 'event', outcome: 'held', reason: 'below_threshold', queue: 1 });
    expect((await log(env))[0].accounts[0]).toMatchObject({ account: 'account-1', excluded: 'below_threshold' });
    const sr = await setup({ ...ONE, ROUTINE_FIRE_URL_2: 'https://api.test/fire-2', ROUTINE_FIRE_TOKEN_2: 'two', CLOUD_DISPATCH_TOKEN_2: 'dispatch-2' } as never);
    await sr.DB.prepare("UPDATE projects SET github = 'example-org/site-backup' WHERE id = 'site-backup'").run();
    await createRequest(ctxOf(sr, OWNER), { ...FEATURE, project_id: 'site-backup', priority: 'urgent', title: 'Việc khẩn của SR' } as never);
    // An SR project: account 1 (lane acme) is no target, account 2 (lane sr) takes it.
    expect(await wakeOne(sr, NOW, 'sr', [], recorder().fetcher, 'site-backup')).toBe('fired');
    const accounts = (await log(sr))[0].accounts;
    expect(accounts.find((a) => a.account === 'account-1')).toMatchObject({ excluded: 'lane_mismatch' });
    expect(accounts.find((a) => a.account === 'account-2')).toMatchObject({ woke: 1 });
  });

  it('is read over MCP: wake_decisions with a limit, and a summary in routine_metrics', async () => {
    const env = await setup();
    await approved(env);
    await fireStandby(env, NOW, recorder().fetcher);
    await wakeOne(env, NOW, 'acme', [], recorder().fetcher, 'pad-order');
    const out = await callTool(env, ctxOf(env, AGENT), 'wake_decisions', { limit: 1 });
    const body = JSON.parse((out.content[0] as { text: string }).text) as { decisions: WakeDecision[]; summary: { total: number; held: number; by_reason: Record<string, number> } };
    expect(body.decisions).toHaveLength(1);
    expect(body.decisions[0].source).toBe('event');
    expect(body.summary).toMatchObject({ total: 2, held: 2, by_reason: { below_threshold: 2 } });
    const metrics = await callTool(env, ctxOf(env, AGENT), 'routine_metrics', {});
    expect(JSON.parse((metrics.content[0] as { text: string }).text).wake_decisions).toMatchObject({ total: 2 });
    expect(await callTool(env, ctxOf(env, PARTNER), 'wake_decisions', {})).toMatchObject({ isError: true });
  });

  it('keeps only decision_log_keep entries, newest first', async () => {
    const env = testEnv();
    await tune(env, { decision_log_keep: 10 });
    for (let i = 0; i < 14; i++) {
      await recordDecision(env, { at: new Date(NOW + i * 1000).toISOString(), source: 'round', queue: i, urgent: 0, unblocker: 0, outcome: 'idle', reason: 'no_room', accounts: [] });
    }
    const all = await log(env, 200);
    expect(all).toHaveLength(10);
    expect(all[0].queue).toBe(13);
    expect(all[9].queue).toBe(4);
    expect(summarize(all)).toMatchObject({ total: 10, woke: 0, held: 10, by_reason: { no_room: 10 } });
  });

  it('a failing log write is reported and never fails the wake', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const env = await setup();
    await approved(env, 'urgent', 'Việc khẩn');
    const real = env.DB.prepare.bind(env.DB);
    (env.DB as unknown as { prepare: (sql: string) => unknown }).prepare = (sql: string) => {
      if (sql.includes('INSERT INTO settings') && sql.includes('ON CONFLICT')) {
        const stmt = real(sql) as { bind: (...a: unknown[]) => { run: () => Promise<unknown> } };
        return { bind: (...args: unknown[]) => (args[0] === 'wake_decisions' ? { run: async () => { throw new Error('d1 down'); } } : stmt.bind(...args)) };
      }
      return real(sql);
    };
    expect(await wakeOne(env, NOW, 'acme', [], recorder().fetcher, 'pad-order')).toBe('fired');
    expect(error.mock.calls.some(([line]) => String(line).includes('wake_decision_log_failed'))).toBe(true);
  });
});
