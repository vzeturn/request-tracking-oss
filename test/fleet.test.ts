import { describe, expect, it } from 'vitest';
import { claimWork, checkWatcher, liveMachines, watcherCheckin, watcherLine, type Send } from '../src/services/fleet';
import { createRequest, listRequests } from '../src/services/requests';
import { AGENT, FEATURE, OWNER, PARTNER, ctxOf, testEnv } from './d1';

const outbox = () => {
  const sent: Array<{ content: string; call: boolean }> = [];
  const send: Send = async (content, call) => { sent.push({ content, call }); };
  return { sent, send };
};

const checkin = (env: ReturnType<typeof testEnv>, machine: string, free: number, projects = [FEATURE.project_id]) =>
  watcherCheckin(env, { machine, name: machine.toUpperCase(), free_units: free, weekly_pct: 40, projects, note: 'ok' });

describe('machines', () => {
  it('keeps one row per machine and returns the live ones', async () => {
    const env = testEnv();
    await checkin(env, 'imac', 4);
    const reply = await checkin(env, 'mac-mini', 8);
    expect(reply.machines?.map((m) => m.id)).toEqual(['imac', 'mac-mini']);
    await checkin(env, 'imac', 2);
    const live = await liveMachines(env, Date.now());
    expect(live.find((m) => m.id === 'imac')).toMatchObject({ free_units: 2, name: 'IMAC', projects: [FEATURE.project_id] });
    expect(await liveMachines(env, Date.now() + 4 * 60_000)).toHaveLength(0);
    await expect(watcherCheckin(env, { machine: 'Bad Name!' })).rejects.toMatchObject({ status: 400 });
  });

  it('lets one machine hold a request, steers new work to the machine with more room and frees it when the lease ends', async () => {
    const env = testEnv();
    const ctx = ctxOf(env, PARTNER);
    const made = await createRequest(ctx, FEATURE);
    await checkin(env, 'imac', 2);
    await checkin(env, 'mac-mini', 8);
    const steered = await claimWork(env, { machine: 'imac', id: made.id });
    expect(steered).toMatchObject({ claimed: false });
    expect(steered.reason).toContain('mac-mini');

    const taken = await claimWork(env, { machine: 'mac-mini', id: made.id, lease_minutes: 30 });
    expect(taken).toMatchObject({ claimed: true, holder: 'mac-mini' });
    expect(await claimWork(env, { machine: 'imac', id: made.id })).toMatchObject({ claimed: false, holder: 'mac-mini' });
    // The holder renews even when another machine now has more room.
    await checkin(env, 'imac', 10);
    expect(await claimWork(env, { machine: 'mac-mini', id: made.id })).toMatchObject({ claimed: true });
    const [summary] = await listRequests(ctxOf(env, AGENT), {});
    expect(summary).toMatchObject({ claimed_by: 'mac-mini' });

    const later = Date.now() + 3 * 3_600_000;
    expect(await claimWork(env, { machine: 'imac', id: made.id }, later)).toMatchObject({ claimed: true, holder: 'imac' });
  });

  it('signs a machine off on purpose: not live, leases freed, no alert (RT-0482)', async () => {
    const env = testEnv();
    const { sent, send } = outbox();
    const made = await createRequest(ctxOf(env, PARTNER), FEATURE);
    await checkin(env, 'imac', 4);
    expect(await claimWork(env, { machine: 'imac', id: made.id })).toMatchObject({ claimed: true });
    const reply = await watcherCheckin(env, { machine: 'imac', offline: true });
    expect(reply.machines).toEqual([]);
    const [summary] = await listRequests(ctxOf(env, AGENT), {});
    expect(summary).toMatchObject({ claimed_by: '' });
    expect(await checkWatcher(env, Date.now() + 30 * 60_000, send)).toBe('ok');
    expect(sent).toHaveLength(0);
    expect(await watcherLine(env, Date.now())).toContain('tắt có chủ đích');
    await checkin(env, 'imac', 4);
    expect(await liveMachines(env, Date.now())).toHaveLength(1);
  });

  it('alerts per machine and names the one that stopped', async () => {
    const env = testEnv();
    const { sent, send } = outbox();
    await checkin(env, 'imac', 4);
    await checkin(env, 'mac-mini', 6);
    const now = Date.now();
    expect(await checkWatcher(env, now + 60_000, send)).toBe('ok');
    (env.DB as unknown as { raw: { exec: (sql: string) => void } }).raw.exec(
      `UPDATE machines SET seen_at = '${new Date(now - 20 * 60_000).toISOString()}' WHERE id = 'mac-mini'`,
    );
    expect(await checkWatcher(env, now, send)).toBe('alerted');
    expect(await checkWatcher(env, now, send)).toBe('silent');
    expect(sent).toHaveLength(1);
    expect(sent[0]!.content).toContain('MAC-MINI');
    expect(sent[0]!.content).toContain('1 máy khác vẫn chạy');
    expect(await watcherLine(env, now)).toContain('MAC-MINI ĐÃ NGỪNG');
    await checkin(env, 'mac-mini', 6);
    expect(await checkWatcher(env, Date.now(), send)).toBe('recovered');
    expect(sent[1]!.content).toContain('điểm danh trở lại');
  });
});

describe('iMac start holds the request (RT-0484)', () => {
  it('claims for the iMac on start so the cloud dispatcher does not take it too', async () => {
    const env = testEnv();
    const { act } = await import('../src/services/workflow');
    const created = await createRequest(ctxOf(env, PARTNER), FEATURE);
    await act(ctxOf(env, OWNER), created.id, 'approve', {});
    await act(ctxOf(env, AGENT), created.id, 'start', { estimate_hours: 1 });
    const row = await env.DB.prepare('SELECT claimed_by, claim_until FROM requests WHERE id = ?').bind(created.id).first<{ claimed_by: string; claim_until: string }>();
    expect(row!.claimed_by).toBe('imac');
    expect(Date.parse(row!.claim_until)).toBeGreaterThan(Date.now());
  });
});
