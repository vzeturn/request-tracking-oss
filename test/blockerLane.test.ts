import { describe, expect, it } from 'vitest';
import { createRequest, getRequest } from '../src/services/requests';
import { act } from '../src/services/workflow';
import { alertReason, planRaises, runBlockerLane, STALE_MS } from '../src/services/blockerLane';
import type { Env } from '../src/env';
import { FEATURE, OWNER, PARTNER, ctxOf, testEnv } from './d1';

const node = (id: number, priority: string, extra: Record<string, string> = {}) =>
  [id, { id, priority, status: 'approved', waiting_on: '', title: `R${id}`, ...extra }] as const;
const edge = (blocked: number, blocker: number, priority = 'normal', since = '2026-11-21T00:00:00.000Z') =>
  ({ blocked, blocker, blocked_priority: priority, since });

async function request(env: Env, priority: string, title: string): Promise<number> {
  const made = await createRequest(ctxOf(env, PARTNER), { ...FEATURE, priority, title } as never);
  await act(ctxOf(env, OWNER), made.id, 'approve');
  return made.id;
}

async function park(env: Env, blocked: number, blocker: number, at: string): Promise<void> {
  await env.DB.prepare(
    "UPDATE requests SET status = 'in_progress', waiting_on = 'hub', waiting_blocked_by = ?, updated_at = ? WHERE id = ?",
  ).bind(blocker, at, blocked).run();
}

const kinds = async (env: Env, id: number, kind: string): Promise<number> =>
  (await env.DB.prepare('SELECT COUNT(*) AS n FROM events WHERE request_id = ? AND kind = ?').bind(id, kind).first<{ n: number }>())!.n;

describe('blocker lane plan (RT-0555)', () => {
  it('raises a blocker to the highest priority it holds up, transitively, never below high', () => {
    const nodes = new Map([node(1, 'urgent'), node(2, 'normal'), node(3, 'low'), node(4, 'low'), node(5, 'normal')]);
    // 1 (urgent) waits on 2, 2 waits on 3; 5 (normal) waits on 4.
    const plans = planRaises(nodes, [edge(1, 2), edge(2, 3), edge(5, 4)]);
    expect(plans).toEqual([
      { id: 2, from: 'normal', to: 'urgent', blocks: [1] },
      { id: 3, from: 'low', to: 'urgent', blocks: [2] },
      { id: 4, from: 'low', to: 'high', blocks: [5] },
    ]);
  });

  it('leaves a blocker already strict enough, a closed one, and a cycle alone', () => {
    const nodes = new Map([node(1, 'high'), node(2, 'urgent'), node(3, 'low', { status: 'delivered' }), node(4, 'high'), node(5, 'high')]);
    expect(planRaises(nodes, [edge(1, 2), edge(1, 3), edge(4, 5), edge(5, 4)])).toEqual([]);
  });

  it('calls a person only when the blocker waits on one or nobody works it for too long', () => {
    const now = Date.parse('2026-11-21T10:00:00.000Z');
    const fresh = new Date(now - 10 * 60_000).toISOString();
    const old = new Date(now - STALE_MS - 60_000).toISOString();
    const base = { id: 1, priority: 'high', status: 'approved', waiting_on: '', title: 'x' };
    expect(alertReason({ ...base, status: 'needs_info' }, fresh, now)).toContain('bổ sung');
    expect(alertReason({ ...base, status: 'in_progress', waiting_on: 'owner' }, fresh, now)).toContain('chủ dự án');
    expect(alertReason(base, fresh, now)).toBe('');
    expect(alertReason(base, old, now)).toContain('giờ');
    const held = { ...base, claimed_by: 'imac', claim_until: new Date(now + 600_000).toISOString() };
    expect(alertReason(held, old, now)).toBe('');
  });
});

describe('blocker lane sweep (RT-0555)', () => {
  it('raises the grant blocking an urgent request, records why, and calls the owner once when it waits on them', async () => {
    const env = testEnv();
    const urgent = await request(env, 'urgent', 'Việc khẩn của khách');
    const grant = await request(env, 'normal', 'Cấp quyền ghi repo');
    const now = Date.now();
    await park(env, urgent, grant, new Date(now).toISOString());
    await env.DB.prepare("UPDATE requests SET status = 'needs_info' WHERE id = ?").bind(grant).run();

    expect(await runBlockerLane(env, now)).toMatchObject({ raised: 1, alerted: 1 });
    expect((await getRequest(ctxOf(env, OWNER), grant)).priority).toBe('urgent');
    expect(await kinds(env, grant, 'priority_raised')).toBe(1);
    expect(await kinds(env, grant, 'blocker_alert')).toBe(1);

    // The next cron run neither raises again nor calls again within the alert window.
    expect(await runBlockerLane(env, now + 5 * 60_000)).toMatchObject({ raised: 0, alerted: 0 });
  });

  it('flags a re-block: a request resumed by one blocker that parks on another within a day', async () => {
    const env = testEnv();
    const stuck = await request(env, 'high', 'Việc cần flyctl');
    const first = await request(env, 'high', 'Cài flyctl lần 1');
    const second = await request(env, 'normal', 'Cài flyctl lần 2');
    const now = Date.now();
    const at = new Date(now - 3_600_000).toISOString();
    await env.DB.prepare("INSERT INTO events (request_id, actor, actor_kind, kind, detail, created_at) VALUES (?, 'hub', 'agent', 'answered', ?, ?)")
      .bind(stuck, `RT-${String(first).padStart(4, '0')} delivered: phần đang chờ đã xong, AI sẽ làm tiếp`, at).run();
    await park(env, stuck, second, new Date(now).toISOString());

    expect(await runBlockerLane(env, now)).toMatchObject({ reblocked: 1 });
    expect((await getRequest(ctxOf(env, OWNER), second)).priority).toBe('urgent');
    expect(await kinds(env, first, 'reblocked')).toBe(1);
    expect(await runBlockerLane(env, now + 60_000)).toMatchObject({ reblocked: 0 });
  });
});
