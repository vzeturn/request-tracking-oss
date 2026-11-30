import { describe, expect, it } from 'vitest';
import { chooseKeeper, mergeInto } from '../src/services/merge';
import { createRequest, getRequest } from '../src/services/requests';
import { addTask, logWork } from '../src/services/work';
import { act } from '../src/services/workflow';
import { AGENT, FEATURE, OWNER, PARTNER, ctxOf, testEnv } from './d1';

describe('merging duplicates', () => {
  it('keeps the request that covers more, never folds away work under way, and falls back to the older one', () => {
    const open = (id: number, status = 'submitted') => ({ id, status });
    expect(chooseKeeper(open(1), open(2), false)).toEqual({ keep: open(2), drop: open(1) });
    expect(chooseKeeper(open(1), open(2), true)).toEqual({ keep: open(1), drop: open(2) });
    expect(chooseKeeper(open(1), open(2), null)).toEqual({ keep: open(1), drop: open(2) });
    expect(chooseKeeper(open(1), open(2, 'in_progress'), true)).toEqual({ keep: open(2, 'in_progress'), drop: open(1) });
    expect(chooseKeeper(open(1, 'in_progress'), open(2, 'in_progress'), true)).toBeNull();
    expect(chooseKeeper(open(1), open(2, 'accepted'), true)).toBeNull();
  });

  it('moves cost and open tasks, carries the content over and points the duplicate at the request that stays', async () => {
    const env = testEnv();
    const owner = ctxOf(env, OWNER);
    const agent = ctxOf(env, AGENT);
    const keep = await createRequest(ctxOf(env, PARTNER), FEATURE);
    const drop = await createRequest(ctxOf(env, PARTNER), {
      ...FEATURE, title: 'In phiếu riêng cho từng món ở bếp', priority: 'high', description: `${FEATURE.description} Kèm ghi chú món.`,
    });
    await act(owner, drop.id, 'approve', {});
    await addTask(agent, drop.id, { title: 'Thêm mẫu phiếu món' });
    await logWork(agent, { request_id: drop.id, kind: 'labor', hours: 1, description: 'Phân tích mẫu phiếu' });

    const kept = await mergeInto(owner, drop.id, keep.id, 'Cùng yêu cầu in phiếu món.');
    expect(kept).toMatchObject({ priority: 'high', status: 'submitted' });
    expect(kept.tasks.map((t) => t.title)).toEqual(['Thêm mẫu phiếu món']);
    expect(kept.work_logs).toHaveLength(1);
    expect(kept.comments.at(-1)!.body).toContain('Kèm ghi chú món.');

    const gone = await getRequest(owner, drop.id);
    expect(gone).toMatchObject({ status: 'cancelled', merged_into: keep.id });
    expect(gone.decision_note).toContain(keep.code);
    expect(gone.work_logs).toHaveLength(0);
  });

  it('refuses partners, self-merges and a duplicate already under way', async () => {
    const env = testEnv();
    const owner = ctxOf(env, OWNER);
    const a = await createRequest(ctxOf(env, PARTNER), FEATURE);
    const b = await createRequest(ctxOf(env, PARTNER), FEATURE);
    await expect(mergeInto(ctxOf(env, PARTNER), b.id, a.id, '')).rejects.toMatchObject({ status: 403 });
    await act(owner, b.id, 'approve', {});
    await act(ctxOf(env, AGENT), b.id, 'start', {});
    await expect(mergeInto(owner, b.id, a.id, '')).rejects.toMatchObject({ status: 409 });
    await expect(mergeInto(owner, a.id, a.id, '')).rejects.toMatchObject({ status: 400 });
    expect((await mergeInto(owner, a.id, b.id, '')).status).toBe('in_progress');
  });

  it('moves hub waits on the duplicate to the request that stays, and frees the keeper from waiting on its own duplicate (RT-0862)', async () => {
    const env = testEnv();
    const owner = ctxOf(env, OWNER); const agent = ctxOf(env, AGENT);
    const keep = await createRequest(agent, FEATURE, { ownerDirect: true });
    const drop = await createRequest(agent, FEATURE, { ownerDirect: true });
    const waiter = await createRequest(agent, FEATURE, { ownerDirect: true });
    await act(agent, keep.id, 'start');
    await act(agent, waiter.id, 'start');
    const at = new Date().toISOString();
    for (const id of [keep.id, waiter.id]) {
      await env.DB.prepare(
        "UPDATE requests SET waiting_on = 'hub', waiting_note = 'Chờ năng lực hub', waiting_blocked_by = ?, updated_at = ? WHERE id = ?",
      ).bind(drop.id, at, id).run();
    }
    await mergeInto(owner, drop.id, keep.id, 'Trùng việc.');
    const moved = await env.DB.prepare('SELECT waiting_on, waiting_blocked_by FROM requests WHERE id = ?').bind(waiter.id).first();
    expect(moved).toEqual({ waiting_on: 'hub', waiting_blocked_by: keep.id });
    const freed = await env.DB.prepare('SELECT waiting_on, waiting_blocked_by, waiting_note FROM requests WHERE id = ?').bind(keep.id).first<Record<string, unknown>>();
    expect(freed).toMatchObject({ waiting_on: 'scheduled', waiting_blocked_by: null });
    expect(String(freed!.waiting_note)).toContain('AI làm tiếp');
  });
});
