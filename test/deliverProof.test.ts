import { describe, expect, it } from 'vitest';
import type { Env } from '../src/env';
import { createRequest, getRequest } from '../src/services/requests';
import { act } from '../src/services/workflow';
import { addTask, logWork, updateTask } from '../src/services/work';
import { setSetting } from '../src/services/settings';
import { CLOUD_LABOR_EVENT, isUiVisible, proofMode } from '../src/services/deliverProof';
import { CLOUD_AGENT as CLOUD } from '../src/mcp/cloud';
import { acceptQueue, bulkAccept } from '../src/services/bulkAccept';
import { overrideAcceptRow } from '../src/services/acceptReview';
import { AGENT, FEATURE, OWNER, ctxOf, testEnv } from './d1';

type Raw = { exec(sql: string): void };
const raw = (env: Env): Raw => (env.DB as unknown as { raw: Raw }).raw;
const SOLUTION = { solution: 'Thêm tùy chọn in một phiếu cho mỗi món.', result: 'Đã chạy trên hệ thống thật.', no_tests_reason: 'Kiểm tra bằng tay trên máy thật.' };

/** The proof gate is off in the shared test env; these tests turn it on to its default ("refuse") or a given mode. */
async function started(mode: string | null, over: Record<string, unknown> = {}) {
  const env = testEnv();
  if (mode === null) raw(env).exec("DELETE FROM settings WHERE key = 'deliver_proof_gate'");
  else await setSetting(env, 'deliver_proof_gate', mode, new Date().toISOString());
  const agent = ctxOf(env, AGENT);
  const made = await createRequest(agent, { ...FEATURE, ...over }, { ownerDirect: true });
  await act(agent, made.id, 'start');
  return { env, agent, id: made.id };
}
const kinds = async (agent: ReturnType<typeof ctxOf>, id: number) => (await getRequest(agent, id)).events.map((e) => e.kind);
const work = (agent: ReturnType<typeof ctxOf>, id: number) => logWork(agent, { request_id: id, description: 'Làm xong phần chính', hours: 1.5 });
// RT-1525: a delivery needs its tasks finished, so the fixture task is done.
const task = async (agent: ReturnType<typeof ctxOf>, id: number) => {
  const detail = await addTask(agent, id, { title: 'Làm phần chính' });
  const added = detail.tasks[detail.tasks.length - 1]!;
  return updateTask(agent, added.id, { status: 'done' });
};
const image = (env: Env, id: number, at = 'a1') => raw(env).exec(
  `INSERT INTO attachments (id, request_id, comment_id, draft, filename, content_type, size, r2_key, uploaded_by, created_at)
   VALUES ('${at}', ${id}, NULL, 0, 'after.png', 'image/png', 10, 'k/${at}', 'x', '2026-11-27T00:00:00Z')`);

describe('deliver proof gate (RT-1354)', () => {
  it('refuses a deliver without log_work', async () => {
    const { agent, id } = await started(null);
    await task(agent, id);
    await expect(act(agent, id, 'deliver', SOLUTION)).rejects.toMatchObject({ code: 'INVALID', fields: expect.objectContaining({ log_work: expect.any(String) }) });
    await work(agent, id);
    expect((await act(agent, id, 'deliver', SOLUTION)).status).toBe('delivered');
  });

  it('does not ask a cloud pass for log_work, which is closed to it, and records that the hub keeps its effort', async () => {
    const { env, agent, id } = await started(null);
    await task(agent, id);
    const cloud = ctxOf(env, CLOUD);
    expect((await act(cloud, id, 'deliver', SOLUTION)).status).toBe('delivered');
    expect(await kinds(agent, id)).toContain(CLOUD_LABOR_EVENT);
  });

  it('needs a task for a feature or bug, or a reason', async () => {
    const { agent, id } = await started(null);
    await work(agent, id);
    await expect(act(agent, id, 'deliver', SOLUTION)).rejects.toMatchObject({ code: 'INVALID' });
    await expect(act(agent, id, 'deliver', { ...SOLUTION, no_tasks_reason: 'short' })).rejects.toMatchObject({ code: 'INVALID' });
    await act(agent, id, 'deliver', { ...SOLUTION, no_tasks_reason: 'Một thay đổi nhỏ, không chia bước.' });
    expect(await kinds(agent, id)).toContain('deliver_no_tasks_reason');
  });

  it('does not need a task for a report', async () => {
    const { agent, id } = await started(null, { type: 'report' });
    await work(agent, id);
    expect((await act(agent, id, 'deliver', SOLUTION)).status).toBe('delivered');
  });

  it('flag mode delivers and records the gap; off mode records nothing', async () => {
    const flagged = await started('flag');
    await act(flagged.agent, flagged.id, 'deliver', SOLUTION);
    expect(await kinds(flagged.agent, flagged.id)).toContain('deliver_missing_proof');
    const off = await started('off');
    await act(off.agent, off.id, 'deliver', SOLUTION);
    expect(await kinds(off.agent, off.id)).not.toContain('deliver_missing_proof');
  });

  it('reports estimate against logged hours', async () => {
    const { env, agent, id } = await started(null);
    raw(env).exec(`UPDATE requests SET estimate_hours = 1 WHERE id = ${id}`);
    await task(agent, id); await work(agent, id);
    await act(agent, id, 'deliver', SOLUTION);
    const e = (await getRequest(agent, id)).events.find((x) => x.kind === 'deliver_estimate_report');
    expect(e?.detail).toBe('estimate 1h, logged 1.5h (+50%)');
  });
});

describe('deliver screenshot gate (RT-1353)', () => {
  const ui = { type: 'ui', title: 'Đổi giao diện danh sách', description: 'Sắp xếp lại cột trên màn hình danh sách.' };
  it('refuses a UI change without a picture, accepts a picture or a reason', async () => {
    const { env, agent, id } = await started(null, ui);
    await task(agent, id); await work(agent, id);
    await expect(act(agent, id, 'deliver', SOLUTION)).rejects.toMatchObject({ code: 'INVALID', fields: expect.objectContaining({ attachment_ids: expect.any(String) }) });
    await expect(act(agent, id, 'deliver', { ...SOLUTION, no_screenshot_reason: 'short' })).rejects.toMatchObject({ code: 'INVALID' });
    await act(agent, id, 'deliver', { ...SOLUTION, no_screenshot_reason: 'Chỉ đổi thứ tự mã, giao diện giữ nguyên.' });
    expect(await kinds(agent, id)).toContain('deliver_screenshot_na');
    const second = await started(null, ui);
    await task(second.agent, second.id); await work(second.agent, second.id);
    image(second.env, second.id);
    expect((await act(second.agent, second.id, 'deliver', { ...SOLUTION, attachment_ids: ['a1'] })).status).toBe('delivered');
    expect(env).toBeTruthy();
  });

  it('treats a feature whose text speaks of a screen as UI-visible, a plain report as not', () => {
    expect(isUiVisible({ type: 'ui' })).toBe(true);
    expect(isUiVisible({ type: 'feature', title: 'Nút xuất báo cáo', description: '', acceptance_criteria: '' })).toBe(true);
    expect(isUiVisible({ type: 'feature', title: 'Đồng bộ dữ liệu', description: 'Chạy nền.', acceptance_criteria: '' })).toBe(false);
    expect(isUiVisible({ type: 'report', title: 'Màn hình', description: '' })).toBe(false);
    expect(proofMode('')).toBe('refuse');
    expect(proofMode('Flag')).toBe('flag');
    expect(proofMode('off')).toBe('off');
  });
});

describe('bulk acceptance (RT-1353)', () => {
  async function delivered(env: Env, state: 'pass' | 'fail' | 'none') {
    const agent = ctxOf(env, AGENT);
    const made = await createRequest(agent, FEATURE, { ownerDirect: true });
    await act(agent, made.id, 'start');
    await act(agent, made.id, 'deliver', SOLUTION);
    if (state !== 'none') {
      const status = state === 'pass' ? 'met' : 'not_met';
      const verdict = JSON.stringify({ criteria: [{ criterion: 'A', status, evidence: 'x', needed: 'y', provider: 'team', clear: true }], summary: 's' });
      // The check of the current delivery (RT-1418: a check of an earlier delivery no longer counts).
      raw(env).exec(`INSERT INTO accept_checks (request_id, delivered_at, state, verdict_json, created_at)
        SELECT id, delivered_at, '${state}', '${verdict}', '2026-11-27T00:00:00Z' FROM requests WHERE id = ${made.id}`);
    }
    return made.id;
  }

  it('lists the AI state per row and accepts only confirmed rows that did not pass', async () => {
    const env = testEnv();
    const [ok, bad, none] = [await delivered(env, 'pass'), await delivered(env, 'fail'), await delivered(env, 'none')];
    const owner = ctxOf(env, OWNER);
    const queue = await acceptQueue(owner);
    expect(queue.map((r) => [r.id, r.ai_state, r.needs_confirm])).toEqual([[ok, 'pass', false], [bad, 'fail', true], [none, 'none', true]]);
    const first = await bulkAccept(owner, { ids: [ok, bad, none], confirm_ids: [none] });
    expect(first.map((r) => r.outcome)).toEqual(['accepted', 'needs_confirm', 'accepted']);
    expect((await getRequest(owner, bad)).status).toBe('delivered');
    expect((await getRequest(owner, none)).status).toBe('accepted');
    const second = await bulkAccept(owner, { ids: [bad], confirm_ids: [bad] });
    expect(second[0]?.outcome).toBe('accepted');
  });

  it('RT-1418: a confirmed row is still blocked while an open line has no waiver reason', async () => {
    const env = testEnv();
    await setSetting(env, 'accept_ai_gate', 'refuse', new Date().toISOString());
    const bad = await delivered(env, 'fail');
    const owner = ctxOf(env, OWNER);
    const [blocked] = await bulkAccept(owner, { ids: [bad], confirm_ids: [bad] });
    expect(blocked).toMatchObject({ outcome: 'blocked', ai_state: 'fail', error: expect.stringContaining('dòng 1 (A)') });
    expect((await getRequest(owner, bad)).status).toBe('delivered');
    const review = (await getRequest(owner, bad)).accept_review!;
    await overrideAcceptRow(owner, bad, { check_id: review.check_id, index: 0, decision: 'dismissed', note: 'Đã thử tay, đạt' });
    const [after] = await bulkAccept(owner, { ids: [bad] });
    expect(after).toMatchObject({ outcome: 'accepted', ai_state: 'pass' });
  });

  it('rejects an empty selection', async () => {
    await expect(bulkAccept(ctxOf(testEnv(), OWNER), { ids: [] })).rejects.toMatchObject({ code: 'INVALID' });
  });
});
