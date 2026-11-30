import { describe, expect, it } from 'vitest';
import { createRequest } from '../src/services/requests';
import { act, setWaiting } from '../src/services/workflow';
import { DEFERRAL_PULLED_EVENT, EARLY_RESUME_EVENT, isSelfDeferral, referencedRequests, runScheduledSweep } from '../src/services/scheduledSweep';
import { AGENT, FEATURE, OWNER, ctxOf, testEnv } from './d1';

describe('referencedRequests', () => {
  it('reads codes, lists and ranges from wait notes', () => {
    expect(referencedRequests('Chờ RT-0830/0826/0844/0848')).toEqual([830, 826, 844, 848]);
    expect(referencedRequests('Chờ RT-0810 và RT-0813 xong')).toEqual([810, 813]);
    expect(referencedRequests('Chờ 4 yêu cầu con RT-0868..RT-0871')).toEqual([868, 869, 870, 871]);
    expect(referencedRequests('Đã tách thành RT-0837 đến RT-0841')).toEqual([837, 838, 839, 840, 841]);
    expect(referencedRequests('Chờ các RT con 0755-0763, 0770, 0771')).toHaveLength(11);
  });

  it('ignores notes that are not waits, years, migrations and huge ranges', () => {
    expect(referencedRequests('Làm tiếp sau 2026-11-25, migration 0069')).toEqual([]);
    expect(referencedRequests('Đã sửa RT-0830')).toEqual([]);
    expect(referencedRequests('Chờ RT-0100..RT-0900')).toEqual([]);
  });
});

describe('scheduled sweep (RT-0879)', () => {
  it('resumes a wait once every named request is finished, and only then', async () => {
    const env = testEnv();
    const agent = ctxOf(env, AGENT);
    const child = await createRequest(agent, FEATURE, { ownerDirect: true });
    const parent = await createRequest(agent, FEATURE, { ownerDirect: true });
    await act(agent, parent.id, 'start');
    const later = new Date(Date.now() + 3 * 86_400_000).toISOString();
    const code = `RT-${String(child.id).padStart(4, '0')}`;
    await setWaiting(agent, parent.id, { waiting_on: 'scheduled', resume_at: later, note: `Chờ ${code} xong` });

    expect(await runScheduledSweep(env)).toEqual([]);

    await env.DB.prepare("UPDATE requests SET status = 'delivered' WHERE id = ?").bind(child.id).run();
    expect(await runScheduledSweep(env)).toEqual([parent.id]);
    const row = await env.DB.prepare('SELECT waiting_on, waiting_until FROM requests WHERE id = ?').bind(parent.id)
      .first<{ waiting_on: string; waiting_until: string }>();
    expect(row?.waiting_on).toBe('scheduled');
    expect(Date.parse(row!.waiting_until)).toBeLessThanOrEqual(Date.now());
    const event = await env.DB.prepare('SELECT detail FROM events WHERE request_id = ? AND kind = ?').bind(parent.id, EARLY_RESUME_EVENT)
      .first<{ detail: string }>();
    expect(event?.detail).toContain(code);
    expect(await runScheduledSweep(env)).toEqual([]);
  });
});

describe('self-deferral (RT-0897)', () => {
  it('tells a session postponing its own work from a real wait', () => {
    expect(isSelfDeferral('Tiêu chí cần số đo staging; sẽ tách thành 3 việc (capture bàn mở, hub recheck)')).toBe(true);
    expect(isSelfDeferral('Tách thành 3 nhóm (đọc nhẹ + cache; pool + metric) và làm lần lượt')).toBe(true);
    expect(isSelfDeferral('[tách việc] lượt này chỉ khảo sát, lượt sau sửa')).toBe(true);
    expect(isSelfDeferral('Đã tách thành RT-0837 đến RT-0841; chờ các yêu cầu con')).toBe(false);
    expect(isSelfDeferral('Chờ lần kiểm tra hạ tầng hằng ngày 23/11 và 24/11 (cần 3 lần sạch liên tiếp)')).toBe(false);
    expect(isSelfDeferral('Chờ đối tác cài agent tại chỗ')).toBe(false);
    expect(isSelfDeferral('[cần iMac] ký bản phát hành, phần còn lại để sau')).toBe(false);
    // RT-0824/0825: English "continue with", and the request naming only itself, are still self-deferrals.
    expect(isSelfDeferral('Slice PR #337 merged; continue with spool transport + bill template wiring.')).toBe(true);
    expect(isSelfDeferral('Các yêu cầu con đã xong; phiên sau kiểm tổng thể và deliver RT-0825.', 825)).toBe(true);
    expect(isSelfDeferral('Các yêu cầu con đã xong; phiên sau kiểm tổng thể và deliver RT-0825.', 826)).toBe(false);
  });

  it('makes an AI self-deferral due in two minutes, keeps a real wait and an owner schedule', async () => {
    const env = testEnv();
    const agent = ctxOf(env, AGENT);
    const later = new Date(Date.now() + 10 * 3_600_000).toISOString();
    const deferred = await createRequest(agent, FEATURE, { ownerDirect: true });
    const real = await createRequest(agent, FEATURE, { ownerDirect: true });
    const owned = await createRequest(agent, FEATURE, { ownerDirect: true });
    for (const r of [deferred, real, owned]) await act(agent, r.id, 'start');
    await setWaiting(agent, deferred.id, { waiting_on: 'scheduled', resume_at: later, note: 'Sẽ tách thành 3 việc và làm lần lượt' });
    await setWaiting(agent, real.id, { waiting_on: 'scheduled', resume_at: later, note: 'Chờ đủ 1 ngày dữ liệu đo trên production' });
    await setWaiting(ctxOf(env, OWNER), owned.id, { waiting_on: 'scheduled', resume_at: later, note: 'Sẽ tách thành 3 việc và làm lần lượt' });
    const until = async (id: number) => (await env.DB.prepare('SELECT waiting_until FROM requests WHERE id = ?').bind(id)
      .first<{ waiting_until: string }>())?.waiting_until ?? '';
    expect(Date.parse(await until(deferred.id)) - Date.now()).toBeLessThanOrEqual(2 * 60_000);
    expect(await until(real.id)).toBe(later);
    expect(await until(owned.id)).toBe(later);
  });

  it('pulls an existing self-deferral due now and records it', async () => {
    const env = testEnv();
    const agent = ctxOf(env, AGENT);
    const r = await createRequest(agent, FEATURE, { ownerDirect: true });
    await act(agent, r.id, 'start');
    const later = new Date(Date.now() + 10 * 3_600_000).toISOString();
    await env.DB.prepare("UPDATE requests SET waiting_on = 'scheduled', waiting_until = ?, waiting_note = ? WHERE id = ?")
      .bind(later, 'Tách thành 3 nhóm, làm lần lượt', r.id).run();
    expect(await runScheduledSweep(env)).toEqual([r.id]);
    const event = await env.DB.prepare('SELECT kind FROM events WHERE request_id = ? AND kind = ?').bind(r.id, DEFERRAL_PULLED_EVENT).first();
    expect(event).not.toBeNull();
  });
});
