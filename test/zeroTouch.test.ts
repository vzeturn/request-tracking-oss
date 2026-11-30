import { describe, expect, it } from 'vitest';
import type { Actor, Env } from '../src/env';
import { DEMO_TOOLS } from '../src/mcp/demoTools';
import { createRequest } from '../src/services/requests';
import { act } from '../src/services/workflow';
import { HUB_SHARE_TARGET_PCT, isMachine, zeroTouchDaily, zeroTouchDays, ZERO_TOUCH_TARGET_PCT, type TouchEvent } from '../src/services/zeroTouch';
import { AGENT, FEATURE, OWNER, PARTNER, ctxOf, testEnv } from './d1';

// RT-1598 (ADR 0167): per Vietnam day, how many closed requests no person touched after filing, by worker; target 90%.

const ev = (over: Partial<TouchEvent>): TouchEvent =>
  ({ request_id: 1, actor: 'AI (iMac)', actor_kind: 'agent', kind: 'action:deliver', detail: '', created_at: '2026-11-29T01:00:00Z', ...over });
const SWEEP: Actor = { kind: 'owner', id: 'system:acceptance-sweep', name: 'Hệ thống (quét nghiệm thu)', source: 'web' };
const CLOUD: Actor = { kind: 'agent', id: 'agent:cloud', name: 'AI (cloud)', source: 'mcp' };

describe('what counts as a human touch', () => {
  it('reads agents, system and hub actors as machines, people as people', () => {
    expect(isMachine(ev({}))).toBe(true);
    expect(isMachine(ev({ actor: 'AI hub', actor_kind: 'system' }))).toBe(true);
    expect(isMachine(ev({ actor: 'Hệ thống (quét nghiệm thu)', actor_kind: 'owner', kind: 'action:accept' }))).toBe(true);
    expect(isMachine(ev({ actor: 'AI hub (tự nghiệm thu)', actor_kind: 'owner', kind: 'action:accept' }))).toBe(true);
    // The hub's "Trợ lý AI (...)" owner-kind actors are machines too (HUB_OWNER_ACTOR_NAMES).
    expect(isMachine(ev({ actor: 'Trợ lý AI (nghiệm thu)', actor_kind: 'owner', kind: 'ai_accept_sendback' }))).toBe(true);
    expect(isMachine(ev({ actor: 'Trợ lý AI (xếp lịch)', actor_kind: 'owner', kind: 'blocker_alert' }))).toBe(true);
    expect(isMachine(ev({ actor: 'Chủ dự án', actor_kind: 'owner', kind: 'action:approve' }))).toBe(false);
    expect(isMachine(ev({ actor: 'An (Acme)', actor_kind: 'partner', kind: 'action:accept' }))).toBe(false);
  });

  it('reads an auto-unblock answer recorded in the owner\'s name before RT-1598 as a machine, a real answer as a person', () => {
    const owner = { actor: 'Chủ dự án', actor_kind: 'owner', kind: 'answered' };
    expect(isMachine(ev({ ...owner, detail: 'RT-1500 hoàn tất: phần đang chờ đã xong, AI sẽ làm tiếp' }))).toBe(true);
    expect(isMachine(ev({ ...owner, detail: 'RT-1500 tạm dừng dài, không giữ tệp nữa: làm tiếp ngay' }))).toBe(true);
    expect(isMachine(ev({ ...owner, detail: 'RT-1500: Cấp quyền xong, AI làm tiếp' }))).toBe(true);
    expect(isMachine(ev({ ...owner, detail: 'Đã trả lời phần đang chờ; AI sẽ làm tiếp' }))).toBe(false);
  });
});

describe('the zero-touch days', () => {
  const dates = ['2026-11-29', '2026-11-28'];
  it('splits each Vietnam day by the last deliverer and counts the requests no person touched', () => {
    const closed = [
      { id: 1, project_id: 'p', closed_at: '2026-11-28T17:30:00Z', deliverer: 'AI (iMac)', deliverer_kind: 'agent' }, // 00:30 on 29/11 GMT+7
      { id: 2, project_id: 'p', closed_at: '2026-11-29T03:00:00Z', deliverer: 'AI (cloud)', deliverer_kind: 'agent' },
      { id: 3, project_id: 'p', closed_at: '2026-11-29T04:00:00Z', deliverer: 'AI hub (tự kiểm tra)', deliverer_kind: 'agent' },
      { id: 4, project_id: 'q', closed_at: '2026-11-28T16:59:00Z', deliverer: 'Chủ dự án', deliverer_kind: 'owner' }, // 23:59 on 28/11
      { id: 5, project_id: 'q', closed_at: '2026-11-28T05:00:00Z', deliverer: null, deliverer_kind: null },
    ];
    const touches = [
      ev({ request_id: 2, actor: 'Chủ dự án', actor_kind: 'owner', kind: 'action:approve', created_at: '2026-11-29T01:00:00Z' }),
      ev({ request_id: 3, actor: 'Hệ thống (quét nghiệm thu)', actor_kind: 'owner', kind: 'action:accept' }),
      ev({ request_id: 4, actor: 'Chủ dự án', actor_kind: 'owner', kind: 'action:deliver', created_at: '2026-11-28T10:00:00Z' }),
    ];
    const [today, yesterday] = zeroTouchDays(closed, touches, dates);
    expect(today).toMatchObject({ date: '2026-11-29', closed: 3, zero_touch: 2, pct: 66.7, met: false });
    expect(today!.by_worker).toEqual({
      imac: { closed: 1, zero_touch: 1, pct: 100 }, cloud: { closed: 1, zero_touch: 0, pct: 0 },
      hub: { closed: 1, zero_touch: 1, pct: 100 }, person: { closed: 0, zero_touch: 0, pct: null }, none: { closed: 0, zero_touch: 0, pct: null },
    });
    // RT-1621: the hub finished 1 of the 3 requests closed that day, under its 50% target; none the day before.
    expect(today).toMatchObject({ hub_closed: 1, hub_share_pct: 33.3, hub_share_met: false });
    expect(yesterday).toMatchObject({ hub_closed: 0, hub_share_pct: 0, hub_share_met: false });
    expect(today!.touched).toEqual([{ request: 'RT-0002', project: 'p', by: 'Chủ dự án', kind: 'action:approve', at: '2026-11-29T01:00:00Z' }]);
    expect(yesterday).toMatchObject({ date: '2026-11-28', closed: 2, zero_touch: 1, pct: 50 });
    expect(yesterday!.by_worker.person).toEqual({ closed: 1, zero_touch: 0, pct: 0 });
    expect(yesterday!.by_worker.none).toEqual({ closed: 1, zero_touch: 1, pct: 100 });
  });

  it('meets the target at 90% and has no share on a day nothing closed', () => {
    const closed = Array.from({ length: 10 }, (_, i) => ({ id: i + 1, project_id: 'p', closed_at: '2026-11-29T03:00:00Z', deliverer: 'AI (iMac)', deliverer_kind: 'agent' }));
    const touches = [ev({ request_id: 1, actor: 'An (Acme)', actor_kind: 'partner', kind: 'action:accept' })];
    const [today, yesterday] = zeroTouchDays(closed, touches, dates);
    expect(today).toMatchObject({ closed: 10, zero_touch: 9, pct: 90, met: true });
    expect(yesterday).toMatchObject({ closed: 0, zero_touch: 0, pct: null, met: null });
    expect(yesterday).toMatchObject({ hub_closed: 0, hub_share_pct: null, hub_share_met: null });
    expect(ZERO_TOUCH_TARGET_PCT).toBe(90);
    const hub = closed.map((r, i) => (i < 5 ? { ...r, deliverer: 'AI hub (giao việc)' } : r));
    expect(zeroTouchDays(hub, [], dates)[0]).toMatchObject({ hub_closed: 5, hub_share_pct: 50, hub_share_met: true });
    expect(HUB_SHARE_TARGET_PCT).toBe(50);
  });
});

describe('the zero-touch report read from D1', () => {
  async function closedBy(env: Env, approveByOwner: boolean, worker: Actor): Promise<number> {
    const made = approveByOwner ? await createRequest(ctxOf(env, PARTNER), FEATURE) : await createRequest(ctxOf(env, AGENT), FEATURE, { ownerDirect: true });
    if (approveByOwner) await act(ctxOf(env, OWNER), made.id, 'approve', {});
    await act(ctxOf(env, worker), made.id, 'start', {});
    await act(ctxOf(env, worker), made.id, 'deliver', { solution: 'Thêm phiếu món.', result: 'In ra 3 phiếu món.' });
    await act(ctxOf(env, SWEEP), made.id, 'accept', { note: 'Tự nghiệm thu.' });
    return made.id;
  }

  it('counts today\'s closed requests, a person\'s approval as a touch, and is for the team only', async () => {
    const env = testEnv();
    await closedBy(env, false, AGENT);
    await closedBy(env, false, CLOUD);
    const touched = await closedBy(env, true, AGENT);
    const report = await zeroTouchDaily(ctxOf(env, OWNER), { days: 2 });
    expect(report).toMatchObject({ target_pct: 90, days_count: 2, total: { closed: 3, zero_touch: 2, pct: 66.7, met: false } });
    expect(report.days[0]).toMatchObject({ closed: 3, zero_touch: 2, hub_closed: 0, hub_share_pct: 0, hub_share_met: false });
    expect(report).toMatchObject({ hub_share_target_pct: 50, total: { hub_closed: 0, hub_share_pct: 0, hub_share_met: false } });
    expect(report.days[0]!.by_worker).toMatchObject({ imac: { closed: 2, zero_touch: 1 }, cloud: { closed: 1, zero_touch: 1 } });
    expect(report.days[0]!.touched.map((t) => t.request)).toEqual([`RT-${String(touched).padStart(4, '0')}`]);
    expect((await zeroTouchDaily(ctxOf(env, OWNER), { days: 2, project: 'other' })).total.closed).toBe(0);
    await expect(zeroTouchDaily(ctxOf(env, PARTNER), {})).rejects.toMatchObject({ status: 403 });
  });

  it('comes with get_ai_growth over MCP', async () => {
    const env = testEnv();
    await closedBy(env, false, AGENT);
    const tool = DEMO_TOOLS.find((t) => t.name === 'get_ai_growth')!;
    const out = (await tool.run(ctxOf(env, OWNER), { zero_touch_days: 3 })) as { weeks: unknown[]; zero_touch: { days: unknown[]; total: { zero_touch: number } } };
    expect(out.weeks.length).toBeGreaterThan(0);
    expect(out.zero_touch.days).toHaveLength(3);
    expect(out.zero_touch.total.zero_touch).toBe(1);
  });
});
