import { describe, expect, it } from 'vitest';
import worker from '../src/index';
import type { Env } from '../src/env';
import { measureMetric, reached } from '../src/services/goalMetrics';
import { closeGoal, createGoal, getGoal, listGoals, updateGoal } from '../src/services/goals';
import { AGENT, OWNER, PARTNER, VIEWER, ctxOf, testEnv } from './d1';

/** RT-0520 (criteria 1 and 3): goals are created, edited and closed by the owner, measured from a fixed metric list. */

// Monday 2026-11-23 09:00 Vietnam time.
const NOW = Date.parse('2026-11-23T02:00:00Z');
const GOAL = {
  project_id: 'pad-order', title: 'Giảm một nửa sự cố PDA trong 30 ngày', metric: 'open_incidents', direction: 'down',
  target: 1, deadline: '2026-12-23', budget_usd: 2,
};

const raw = (env: Env) => (env.DB as unknown as { raw: { exec: (sql: string) => void } }).raw;
function seedRequest(env: Env, id: number, project: string, type: string, priority: string, status: string, severity: string | null = null) {
  raw(env).exec(`INSERT INTO requests (id, project_id, type, title, priority, severity, description, status, requester_email, requester_name,
    created_at, updated_at) VALUES (${id}, '${project}', '${type}', 'Việc số ${id}', '${priority}', ${severity ? `'${severity}'` : 'NULL'},
    'Mô tả đủ dài cho yêu cầu', '${status}', 'an@acme.example', 'An', '2026-11-20T00:00:00.000Z', '2026-11-20T00:00:00.000Z')`);
}

describe('goal metrics', () => {
  it('counts open incidents and bugs of the goal project only (RT-0505 incident definition)', async () => {
    const env = testEnv();
    seedRequest(env, 1, 'pad-order', 'bug', 'urgent', 'in_progress');
    seedRequest(env, 2, 'pad-order', 'bug', 'normal', 'approved', 'critical');
    seedRequest(env, 3, 'pad-order', 'bug', 'normal', 'submitted');
    seedRequest(env, 4, 'pad-order', 'bug', 'urgent', 'accepted');
    seedRequest(env, 5, 'site-backup', 'bug', 'urgent', 'in_progress');
    seedRequest(env, 6, 'pad-order', 'feature', 'urgent', 'in_progress');
    expect(await measureMetric(env, 'open_incidents', 'pad-order', NOW)).toBe(2);
    expect(await measureMetric(env, 'open_bugs', 'pad-order', NOW)).toBe(3);
    expect(await measureMetric(env, 'open_incidents', 'site-backup', NOW)).toBe(1);
  });

  it('counts product alerts seen in the last 7 days and reads autonomy rates without data as unknown', async () => {
    const env = testEnv();
    raw(env).exec(`INSERT INTO alert_incidents (project_id, fingerprint, request_id, count, first_at, last_at, last_comment_at) VALUES
      ('pad-order', 'a', 0, 3, '2026-11-01T00:00:00.000Z', '2026-11-22T00:00:00.000Z', '2026-11-22T00:00:00.000Z'),
      ('pad-order', 'b', 0, 1, '2026-11-01T00:00:00.000Z', '2026-11-10T00:00:00.000Z', '2026-11-10T00:00:00.000Z'),
      ('site-backup', 'c', 0, 1, '2026-11-01T00:00:00.000Z', '2026-11-22T00:00:00.000Z', '2026-11-22T00:00:00.000Z')`);
    expect(await measureMetric(env, 'active_alerts_7d', 'pad-order', NOW)).toBe(1);
    expect(await measureMetric(env, 'reopen_rate', 'pad-order', NOW)).toBeNull();
  });

  it('reads a target in the goal direction', () => {
    expect(reached(1, 1, 'down')).toBe(true);
    expect(reached(2, 1, 'down')).toBe(false);
    expect(reached(0.5, 0.6, 'up')).toBe(false);
    expect(reached(0.7, 0.6, 'up')).toBe(true);
    expect(reached(null, 0, 'down')).toBe(false);
  });
});

describe('goals service', () => {
  it('creates a goal with its baseline and first sample, edits and closes it', async () => {
    const env = testEnv();
    seedRequest(env, 1, 'pad-order', 'bug', 'urgent', 'in_progress');
    seedRequest(env, 2, 'pad-order', 'bug', 'high', 'approved');
    const ctx = ctxOf(env, OWNER);
    const goal = await createGoal(ctx, GOAL, NOW);
    expect(goal).toMatchObject({ status: 'open', baseline: 2, last_value: 2, spent_usd: 0, approval: 'owner', metric_label: 'Sự cố đang mở', project_name: 'Acme PDA Order' });
    expect(goal.samples).toEqual([{ day: '2026-11-23', value: 2 }]);

    const edited = await updateGoal(ctx, goal.id, { target: 0, budget_usd: 3, approval: 'policy' }, NOW);
    expect(edited).toMatchObject({ target: 0, budget_usd: 3, approval: 'policy', status: 'open' });
    const closed = await closeGoal(ctx, goal.id, { note: 'Đổi hướng' }, NOW);
    expect(closed).toMatchObject({ status: 'closed', status_note: 'Đổi hướng' });
    await expect(updateGoal(ctx, goal.id, { target: 1 }, NOW)).rejects.toMatchObject({ status: 409 });
    expect((await listGoals(ctx, { status: 'closed' }, NOW)).map((g) => g.id)).toEqual([goal.id]);
  });

  it('refuses bad input: unknown metric, past deadline, budget out of range, unknown project', async () => {
    const ctx = ctxOf(testEnv(), OWNER);
    await expect(createGoal(ctx, { ...GOAL, metric: 'DROP TABLE requests' }, NOW)).rejects.toMatchObject({ status: 400 });
    await expect(createGoal(ctx, { ...GOAL, deadline: '2026-11-23' }, NOW)).rejects.toMatchObject({ status: 400 });
    await expect(createGoal(ctx, { ...GOAL, budget_usd: 500 }, NOW)).rejects.toMatchObject({ status: 400 });
    await expect(createGoal(ctx, { ...GOAL, project_id: 'nope' }, NOW)).rejects.toMatchObject({ status: 400 });
    await expect(createGoal(ctx, { ...GOAL, sql: 'x' }, NOW)).rejects.toMatchObject({ status: 400 });
  });

  it('opens a goal again when an edit removes the reason it stopped', async () => {
    const env = testEnv();
    const ctx = ctxOf(env, OWNER);
    const goal = await createGoal(ctx, GOAL, NOW);
    raw(env).exec(`UPDATE goals SET status = 'budget_exhausted', spent_usd = 2, notified_at = '2026-11-23T00:00:00.000Z' WHERE id = ${goal.id}`);
    expect((await updateGoal(ctx, goal.id, { title: 'Tên mới của mục tiêu' }, NOW)).status).toBe('budget_exhausted');
    const reopened = await updateGoal(ctx, goal.id, { budget_usd: 4 }, NOW);
    expect(reopened).toMatchObject({ status: 'open', notified_at: null });
  });

  it('is for the owner and the agent only: partners, viewers and capture sessions are refused', async () => {
    const env = testEnv();
    const goal = await createGoal(ctxOf(env, AGENT), GOAL, NOW);
    expect(goal.created_by).toBe(AGENT.name);
    for (const actor of [PARTNER, VIEWER, { ...OWNER, scope: 7 }]) {
      const ctx = ctxOf(env, actor as typeof OWNER);
      await expect(listGoals(ctx, {}, NOW)).rejects.toMatchObject({ status: 403 });
      await expect(getGoal(ctx, goal.id, NOW)).rejects.toMatchObject({ status: 403 });
      await expect(createGoal(ctx, GOAL, NOW)).rejects.toMatchObject({ status: 403 });
      await expect(updateGoal(ctx, goal.id, { target: 0 }, NOW)).rejects.toMatchObject({ status: 403 });
      await expect(closeGoal(ctx, goal.id, {}, NOW)).rejects.toMatchObject({ status: 403 });
    }
  });
});

describe('goals api', () => {
  const exec = { waitUntil: (work: Promise<unknown>) => { void work.catch(() => undefined); }, passThroughOnException() {} };
  const call = (env: unknown, path: string, init: RequestInit = {}) =>
    (worker as { fetch: (r: Request, e: unknown, c: unknown) => Promise<Response> }).fetch(new Request(`https://rt.test${path}`, init), env, exec);
  const send = (method: string, body?: unknown, user?: string): RequestInit => ({
    method, headers: { 'Content-Type': 'application/json', ...(user ? { 'X-Dev-User': user } : {}) }, body: body === undefined ? undefined : JSON.stringify(body),
  });

  it('creates, lists, edits and closes a goal over /api/goals; a partner gets 403', async () => {
    const env = testEnv({ ENVIRONMENT: 'dev', DEV_USER_EMAIL: 'owner@example.com' } as never);
    raw(env).exec("INSERT INTO users (email, name, role, org, active, created_at) VALUES ('an@acme.example', 'An', 'partner', 'acme', 1, '2026-11-01T00:00:00.000Z')");
    const created = await call(env, '/api/goals', send('POST', { ...GOAL, deadline: '2099-01-01' }));
    expect(created.status).toBe(201);
    const goal = await created.json() as { id: number; status: string };
    expect(goal.status).toBe('open');
    const list = await (await call(env, '/api/goals')).json() as { id: number }[];
    expect(list.map((g) => g.id)).toEqual([goal.id]);
    expect((await call(env, `/api/goals/${goal.id}`, send('PATCH', { target: 0 }))).status).toBe(200);
    expect((await call(env, `/api/goals/${goal.id}`, send('PATCH', { metric: 'open_bugs' }))).status).toBe(400);
    const closed = await (await call(env, `/api/goals/${goal.id}/close`, { method: 'POST' })).json() as { status: string };
    expect(closed.status).toBe('closed');

    expect((await call(env, '/api/goals', send('GET', undefined, 'an@acme.example'))).status).toBe(403);
    expect((await call(env, '/api/goals', send('POST', GOAL, 'an@acme.example'))).status).toBe(403);
    expect((await call(env, `/api/goals/${goal.id}/close`, send('POST', {}, 'an@acme.example'))).status).toBe(403);
  });
});
