import { describe, expect, it } from 'vitest';
import type { Env } from '../src/env';
import { runAcceptanceSweep } from '../src/services/acceptSweep';
import { applyVerdict } from '../src/services/acceptApply';
import { acceptanceBlockers } from '../src/services/acceptBlockers';
import { systemAcceptBlock } from '../src/services/acceptGate';
import { runAutoAccept } from '../src/services/autoAccept';
import { OPEN_TASKS_GATE_KEY, OPEN_TASKS_REASON_EVENT, tasksLine } from '../src/services/openTasks';
import { createRequest, getRequest } from '../src/services/requests';
import { SELF_ACCEPTED_EVENT } from '../src/services/selfAccept';
import { setSetting } from '../src/services/settings';
import { addTask, logWork, updateTask } from '../src/services/work';
import { act, confirmDelivery } from '../src/services/workflow';
import { AGENT, FEATURE, OWNER, ctxOf } from './d1';
import { loopEnv, raw } from './acceptKit';

// RT-1525 (ADR 0162): no hand-over and no automatic acceptance while a task of the request is still open.

const set = (env: Env, key: string, value: string) => setSetting(env, key, value, new Date().toISOString());
const VERIFIED = { solution: 'Thêm tùy chọn in một phiếu cho mỗi món.', result: 'Đã chạy trên hệ thống thật.', no_tests_reason: 'Kiểm tra bằng tay trên máy thật.',
  verification: '1. Nơi kiểm tra: https://pda.example.vn/order/1 — order 3 món in ra 1 phiếu tổng và 3 phiếu món.\n2. Nơi kiểm tra: https://pda.example.vn/printers — có công tắc bật tắt theo máy in.' };
const PLAIN = { solution: VERIFIED.solution, result: VERIFIED.result, no_tests_reason: VERIFIED.no_tests_reason };

/** An owner-direct feature, started, with one work log and the given tasks (title → status). */
async function started(env: Env, tasks: Record<string, string>): Promise<{ id: number; taskIds: number[] }> {
  const agent = ctxOf(env, AGENT);
  const made = await createRequest(agent, FEATURE, { ownerDirect: true });
  await act(agent, made.id, 'start');
  await logWork(agent, { request_id: made.id, description: 'Làm xong phần chính', hours: 1 });
  const taskIds: number[] = [];
  for (const [title, status] of Object.entries(tasks)) {
    const detail = await addTask(agent, made.id, { title });
    const task = detail.tasks[detail.tasks.length - 1]!;
    taskIds.push(task.id);
    if (status !== 'todo') await updateTask(agent, task.id, { status, note: status === 'cancelled' ? 'Không cần nữa' : '' });
  }
  return { id: made.id, taskIds };
}
const read = (env: Env, id: number) => getRequest(ctxOf(env, OWNER), id);
const kinds = async (env: Env, id: number) => (await read(env, id)).events.map((e) => e.kind);
const proofOn = async (): Promise<Env> => { const env = loopEnv(); await set(env, 'deliver_proof_gate', 'refuse'); return env; };

describe('deliver with open tasks (RT-1525)', () => {
  it('refuses while a task is open, naming each open task and how to close it', async () => {
    const env = await proofOn();
    const { id } = await started(env, { 'Làm phần chính': 'done', 'Viết test': 'doing', 'Cập nhật tài liệu': 'todo', 'Bỏ ý cũ': 'cancelled' });
    const refused = act(ctxOf(env, AGENT), id, 'deliver', VERIFIED);
    await expect(refused).rejects.toMatchObject({ code: 'INVALID', fields: expect.objectContaining({ update_task: expect.any(String) }) });
    const message = String((await refused.catch((e: Error) => e)).message);
    expect(message).toContain('Còn 2 nhiệm vụ chưa xong');
    expect(message).toContain('"Viết test" (đang làm)');
    expect(message).toContain('"Cập nhật tài liệu" (chưa làm)');
    expect(message).not.toContain('Bỏ ý cũ');
    expect(message).toContain('update_task');
    expect(message).toContain('open_tasks_reason');
    expect((await read(env, id)).status).toBe('in_progress');
  });

  it('a short reason is not enough; a real one delivers, is logged, and the delivery does not close by itself', async () => {
    const env = await proofOn();
    const { id } = await started(env, { 'Làm phần chính': 'done', 'Theo dõi sau phát hành': 'todo' });
    await expect(act(ctxOf(env, AGENT), id, 'deliver', { ...VERIFIED, open_tasks_reason: 'ngắn' })).rejects.toMatchObject({ code: 'INVALID' });
    const done = await act(ctxOf(env, AGENT), id, 'deliver', { ...VERIFIED, open_tasks_reason: 'Theo dõi 24 giờ sau phát hành, làm tiếp ngày mai.' });
    expect(done.status).toBe('delivered');
    const events = (await read(env, id)).events;
    expect(events.find((e) => e.kind === OPEN_TASKS_REASON_EVENT)?.detail).toBe('Theo dõi 24 giờ sau phát hành, làm tiếp ngày mai.');
    expect(events.map((e) => e.kind)).toContain('open_tasks_hold');
  });

  it('delivers and closes once every task is done or cancelled', async () => {
    const env = await proofOn();
    const { id, taskIds } = await started(env, { 'Làm phần chính': 'done', 'Viết test': 'doing' });
    await updateTask(ctxOf(env, AGENT), taskIds[1]!, { status: 'done' });
    expect((await act(ctxOf(env, AGENT), id, 'deliver', VERIFIED)).status).toBe('accepted');
  });

  it('confirm_delivery does not close a delivery while a task is open', async () => {
    const env = loopEnv();
    const { id } = await started(env, { 'Làm phần chính': 'todo' });
    await act(ctxOf(env, AGENT), id, 'deliver', PLAIN);
    const after = await confirmDelivery(ctxOf(env, AGENT), id, { verification: VERIFIED.verification });
    expect(after.status).toBe('delivered');
    expect(after.events.map((e) => e.kind)).toContain('open_tasks_hold');
  });
});

describe('acceptance while tasks are open (RT-1525)', () => {
  it('the acceptance check line says whether all tasks are done, with the hand-over reason', async () => {
    const env = loopEnv();
    const all = await started(env, { 'Làm phần chính': 'done', 'Bỏ ý cũ': 'cancelled' });
    expect(await tasksLine(env, all.id)).toContain('tất cả nhiệm vụ đã xong (1/1)');
    const open = await started(env, { 'Làm phần chính': 'done', 'Theo dõi': 'doing' });
    await act(ctxOf(env, AGENT), open.id, 'deliver', { ...PLAIN, open_tasks_reason: 'Theo dõi thêm một ngày rồi đóng.' });
    const line = await tasksLine(env, open.id);
    expect(line).toContain('còn 1 nhiệm vụ chưa xong (1/2 xong)');
    expect(line).toContain('"Theo dõi" (đang làm)');
    expect(line).toContain('Theo dõi thêm một ngày rồi đóng.');
  });

  it('no system actor accepts: AI pass, time rule, blockers and the sweep all hold', async () => {
    const env = loopEnv();
    const { id } = await started(env, { 'Làm phần chính': 'todo' });
    await act(ctxOf(env, AGENT), id, 'deliver', PLAIN);
    expect(await systemAcceptBlock(env, id, '')).toBe('open_tasks');
    const blockers = await acceptanceBlockers(env, raw(env).prepare('SELECT * FROM requests WHERE id = ?').get(id) as Record<string, unknown>);
    expect(blockers).toContainEqual(expect.objectContaining({ kind: 'open_tasks', waivable: false }));
    const request = raw(env).prepare('SELECT * FROM requests WHERE id = ?').get(id) as Record<string, unknown>;
    const verdict = { overall: 'pass' as const, criteria: [], missing_tools: [], summary: 'đạt' };
    expect(await applyVerdict(env, request, verdict, 'pass', [])).toBe('open_tasks_hold');
    raw(env).exec(`UPDATE requests SET delivered_at = '2026-01-01T00:00:00Z' WHERE id = ${id}`);
    await runAutoAccept(env, Date.now());
    await expect(act(ctxOf(env, AGENT), id, 'accept', {})).rejects.toBeTruthy();
    expect((await read(env, id)).status).toBe('delivered');
  });

  it('the hub self-accept never accepts while a task is open, even in owner mode', async () => {
    const env = loopEnv();
    await set(env, 'ai_owner_mode_until', new Date(Date.now() + 3600_000).toISOString());
    const { id } = await started(env, { 'Làm phần chính': 'todo' });
    await act(ctxOf(env, AGENT), id, 'deliver', PLAIN);
    raw(env).exec(`INSERT INTO accept_checks (request_id, delivered_at, state, verdict_json, created_at)
      SELECT id, delivered_at, 'pass', '{"criteria":[{"criterion":"A","status":"met","evidence":"x","needed":"","provider":"team","clear":true}],"summary":"s"}', '2026-11-27T00:00:00Z' FROM requests WHERE id = ${id}`);
    const run = await runAcceptanceSweep(env, Date.now());
    expect(run).toMatchObject({ accepted: 0, self_accepted: 0 });
    expect((await read(env, id)).status).toBe('delivered');
    expect(await kinds(env, id)).not.toContain(SELF_ACCEPTED_EVENT);
  });

  it('the owner in person still accepts; open_tasks_gate=off lets the system close as before', async () => {
    const env = loopEnv();
    const first = await started(env, { 'Làm phần chính': 'todo' });
    await act(ctxOf(env, AGENT), first.id, 'deliver', PLAIN);
    expect((await act(ctxOf(env, OWNER), first.id, 'accept', {})).status).toBe('accepted');
    await set(env, OPEN_TASKS_GATE_KEY, 'off');
    const second = await started(env, { 'Làm phần chính': 'todo' });
    expect(await systemAcceptBlock(env, second.id, '')).toBe('');
    expect((await act(ctxOf(env, AGENT), second.id, 'deliver', VERIFIED)).status).toBe('accepted');
  });
});
