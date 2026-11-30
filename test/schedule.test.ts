import { describe, expect, it } from 'vitest';
import { createRequest, getRequest, updateDelivery } from '../src/services/requests';
import { plan, replan, type PlanItem } from '../src/services/schedule';
import { AGENT, FEATURE, OWNER, PARTNER, ctxOf, testEnv } from './d1';

// Monday 2026-11-16, 09:00 in Vietnam.
const MONDAY = Date.parse('2026-11-16T02:00:00Z');
const item = (id: number, priority: string, remaining: number, extra: Partial<PlanItem> = {}): PlanItem => ({
  id, status: 'approved', priority, desired_date: null, created_at: `2026-11-0${id}T00:00:00Z`, remaining, ...extra,
});

describe('scheduler', () => {
  it('queues work in progress first, then by priority, filling working days only', () => {
    const planned = plan([
      item(1, 'low', 4), item(2, 'urgent', 3), item(3, 'normal', 6), item(4, 'normal', 2, { status: 'in_progress' }),
      item(5, 'normal', 30),
    ], MONDAY, 6);
    expect(planned.get(4)).toBe('2026-11-16'); // under way: 2 h on Monday
    expect(planned.get(2)).toBe('2026-11-16'); // urgent: 3 h, Monday still has room
    expect(planned.get(3)).toBe('2026-11-17'); // 1 h Monday + 5 h Tuesday
    expect(planned.get(5)).toBe('2026-11-23'); // 30 h from Tuesday, skipping Sunday the 22nd
    expect(planned.get(1)).toBe('2026-11-24'); // low goes last
  });

  it('puts a confirmed emergency ahead of work under way, but not one still waiting for approval', () => {
    const planned = plan([
      item(1, 'normal', 12, { status: 'in_progress' }), item(2, 'high', 2, { severity: 'critical' }),
      item(3, 'urgent', 2, { status: 'submitted' }),
    ], MONDAY, 6);
    expect(planned.get(2)).toBe('2026-11-16'); // critical bug, approved: first, today
    expect(planned.get(1)).toBe('2026-11-18'); // 4 h Monday, 6 h Tuesday, 2 h Wednesday
    expect(planned.get(3)).toBe('2026-11-18'); // claimed urgent but not confirmed: after the work under way
  });

  it('dates open requests itself but never moves a date set by hand', async () => {
    const env = testEnv();
    const first = await createRequest(ctxOf(env, PARTNER), FEATURE);
    const second = await createRequest(ctxOf(env, AGENT), FEATURE, { ownerDirect: true });
    await updateDelivery(ctxOf(env, OWNER), second.id, { planned_date: '2026-12-31' });
    expect(await replan(env, MONDAY)).toMatchObject({ open: 2, moved: 1 });
    const auto = await getRequest(ctxOf(env, OWNER), first.id);
    expect(auto).toMatchObject({ planned_by: 'ai', updated_at: first.updated_at });
    expect(auto.planned_date).toMatch(/^2026-11-1[67]$/);
    expect(await getRequest(ctxOf(env, OWNER), second.id)).toMatchObject({ planned_date: '2026-12-31', planned_by: 'manual' });
    expect(await replan(env, MONDAY)).toMatchObject({ moved: 0 });
  });
});
