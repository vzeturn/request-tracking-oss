import { describe, expect, it } from 'vitest';
import { availableActions, canDo, parseRequestCode, requestCode, requiredFields, validateRequestInput } from '../src/shared';
import { createRequest, getRequest, listRequests, updateDelivery } from '../src/services/requests';
import { act, addComment, confirmDelivery, answerOption, answerText, passAudit, saveHandoff, setWaiting } from '../src/services/workflow';
import { addTask, getCostMonth, ingestStatement, logWork, updateTask } from '../src/services/work';
import { openAttachment, uploadAttachment } from '../src/services/files';
import { listProjects } from '../src/services/admin';
import { AGENT, COVERS, FEATURE, OTHER_PARTNER, OWNER, PARTNER, VIEWER, ctxOf, testEnv } from './d1';

const rejects = async (work: Promise<unknown>, code: string) => {
  await expect(work).rejects.toMatchObject({ code });
};

describe('rules', () => {
  it('lets only the owner approve or reject', () => {
    expect(canDo('approve', 'submitted', 'owner')).toBe(true);
    expect(canDo('approve', 'submitted', 'partner')).toBe(false);
    expect(canDo('approve', 'submitted', 'agent')).toBe(false);
    expect(canDo('reject', 'submitted', 'agent')).toBe(false);
    expect(availableActions('delivered', 'agent')).toEqual([]);
  });
  it('lets a partner withdraw only before work starts', () => {
    expect(canDo('cancel', 'submitted', 'partner')).toBe(true);
    expect(canDo('cancel', 'in_progress', 'partner')).toBe(false);
    expect(canDo('cancel', 'in_progress', 'owner')).toBe(true);
  });
  it('formats and parses request codes', () => {
    expect(requestCode(12)).toBe('RT-0012');
    expect(parseRequestCode('rt-0012')).toBe(12);
    expect(parseRequestCode('12')).toBe(12);
    expect(parseRequestCode('abc')).toBeNull();
  });
});

describe('validation', () => {
  it('accepts a complete feature request', () => {
    const { value, errors } = validateRequestInput(FEATURE);
    expect(errors).toEqual({});
    expect(value?.title).toBe(FEATURE.title);
  });
  it('asks only for a title and a description, plus the severity of a bug', () => {
    expect(requiredFields('bug')).toEqual(['description']);
    const short = validateRequestInput({ project_id: 'pad-order', type: 'bug', priority: 'high', title: 'Lỗi in phiếu bếp', description: 'ngắn' });
    expect(short.value).toBeNull();
    expect(Object.keys(short.errors).sort()).toEqual(['description', 'severity']);
    const enough = validateRequestInput({
      project_id: 'pad-order', type: 'bug', priority: 'high', severity: 'major', title: 'Lỗi in phiếu bếp',
      description: 'Phiếu bếp in thiếu cột ghi chú từ sáng nay ở chi nhánh 1.',
    });
    expect(enough.errors).toEqual({});
  });
});

describe('request lifecycle', () => {
  it('runs submitted -> approved -> in_progress -> needs_info -> in_progress -> delivered -> accepted', async () => {
    const env = testEnv();
    const partner = ctxOf(env, PARTNER); const owner = ctxOf(env, OWNER); const agent = ctxOf(env, AGENT);
    const created = await createRequest(partner, FEATURE);
    expect(created.status).toBe('submitted');
    expect(created.code).toBe('RT-0001');

    await rejects(act(agent, created.id, 'start'), 'WRONG_STATUS');
    await rejects(act(agent, created.id, 'approve'), 'FORBIDDEN');
    await rejects(act(partner, created.id, 'approve'), 'FORBIDDEN');

    expect((await act(owner, created.id, 'approve', { note: 'Đồng ý, làm trong tuần.' })).status).toBe('approved');
    expect((await act(agent, created.id, 'start')).status).toBe('in_progress');

    const asked = await act(agent, created.id, 'request_info', { note: 'Phiếu món in ở máy in nào?' });
    expect(asked.status).toBe('needs_info');
    expect(asked.comments.at(-1)).toMatchObject({ kind: 'question' });

    const answered = await act(partner, created.id, 'resubmit', { note: 'In ở máy in bếp nóng.' });
    expect(answered.status).toBe('in_progress');
    expect(answered.comments.at(-1)).toMatchObject({ kind: 'answer' });

    await rejects(act(agent, created.id, 'deliver', { solution: 'x', result: 'y' }), 'INVALID');
    const delivered = await act(agent, created.id, 'deliver', {
      solution: 'Thêm tùy chọn in một phiếu cho mỗi món.', result: 'Đã chạy trên hệ thống thật, bật trong Cài đặt máy in.',
    });
    expect(delivered.status).toBe('delivered');
    await rejects(act(agent, created.id, 'accept'), 'FORBIDDEN');
    const accepted = await act(partner, created.id, 'accept');
    expect(accepted.status).toBe('accepted');
    expect(accepted.events.map((e) => e.kind)).toContain('action:accept');
  });

  it('returns to submitted when information was requested before approval', async () => {
    const env = testEnv();
    const made = await createRequest(ctxOf(env, PARTNER), FEATURE);
    await act(ctxOf(env, OWNER), made.id, 'request_info', { note: 'Cần ảnh mẫu phiếu.' });
    expect((await act(ctxOf(env, PARTNER), made.id, 'resubmit', { note: 'Đã gửi kèm ảnh mẫu.' })).status).toBe('submitted');
  });

  it('reopens a closed request for more detail: back to the owner, with a reason', async () => {
    const env = testEnv(); const owner = ctxOf(env, OWNER); const partner = ctxOf(env, PARTNER);
    const made = await createRequest(partner, FEATURE);
    const rejected = await act(owner, made.id, 'reject', { note: 'Chưa rõ phạm vi.' });
    expect(rejected.closed_at).not.toBeNull();
    await rejects(act(partner, made.id, 'reopen'), 'INVALID');
    const reopened = await act(partner, made.id, 'reopen', { note: 'Bổ sung: chỉ áp dụng cho máy in bếp nóng.' });
    expect(reopened.status).toBe('submitted');
    expect(reopened.closed_at).toBeNull();
    expect((await act(owner, made.id, 'approve')).status).toBe('approved');
  });

  it('sends a delivery back to work when it is reopened before acceptance', async () => {
    const env = testEnv(); const agent = ctxOf(env, AGENT);
    const made = await createRequest(ctxOf(env, PARTNER), FEATURE);
    await act(ctxOf(env, OWNER), made.id, 'approve');
    await act(agent, made.id, 'start');
    await act(agent, made.id, 'deliver', { solution: 'Thêm tùy chọn in.', result: 'Đã bật trên hệ thống thật.' });
    expect((await act(ctxOf(env, PARTNER), made.id, 'reopen', { note: 'Phiếu món chưa có ghi chú.' })).status).toBe('in_progress');
  });

  it('keeps the agent off a request until the owner has taken it on', async () => {
    const env = testEnv(); const agent = ctxOf(env, AGENT); const owner = ctxOf(env, OWNER);
    const made = await createRequest(ctxOf(env, PARTNER), FEATURE);
    expect((await listRequests(agent, { status: ['approved', 'in_progress', 'needs_info'] })).map((r) => r.id)).not.toContain(made.id);
    await rejects(act(agent, made.id, 'request_info', { note: 'In ở máy in nào?' }), 'NOT_APPROVED');
    await rejects(addTask(agent, made.id, { title: 'Thêm tùy chọn in' }), 'NOT_APPROVED');
    await rejects(logWork(agent, { request_id: made.id, hours: 1, description: 'Khảo sát yêu cầu' }), 'NOT_APPROVED');
    await rejects(updateDelivery(agent, made.id, { estimate_hours: 2 }), 'NOT_APPROVED');
    await rejects(addComment(agent, made.id, { body: 'Đã xem yêu cầu.' }), 'NOT_APPROVED');
    // A question the owner asked before approving leaves the request with the owner as well.
    await act(owner, made.id, 'request_info', { note: 'Cần ảnh mẫu phiếu.' });
    await rejects(addTask(agent, made.id, { title: 'Thêm tùy chọn in' }), 'NOT_APPROVED');
    await act(ctxOf(env, PARTNER), made.id, 'resubmit', { note: 'Đã gửi kèm ảnh mẫu.' });
    await act(owner, made.id, 'approve');
    expect((await listRequests(agent, { status: ['approved', 'in_progress', 'needs_info'] })).map((r) => r.id)).toContain(made.id);
    expect((await addTask(agent, made.id, { title: 'Thêm tùy chọn in' })).tasks).toHaveLength(1);
    expect((await act(agent, made.id, 'start')).status).toBe('in_progress');
  });

  it('requires a reason to reject and refuses a repeated decision', async () => {
    const env = testEnv(); const owner = ctxOf(env, OWNER);
    const made = await createRequest(ctxOf(env, PARTNER), FEATURE);
    await rejects(act(owner, made.id, 'reject'), 'INVALID');
    await act(owner, made.id, 'reject', { note: 'Trùng với RT khác.' });
    await rejects(act(owner, made.id, 'approve'), 'WRONG_STATUS');
  });

  it('records owner-direct work from the agent as approved, and refuses plain agent requests', async () => {
    const env = testEnv(); const agent = ctxOf(env, AGENT);
    await rejects(createRequest(agent, FEATURE), 'FORBIDDEN');
    const made = await createRequest(agent, FEATURE, { ownerDirect: true });
    expect(made.status).toBe('approved');
    expect(made.requester_name).toContain('Chủ dự án');
    await rejects(createRequest(ctxOf(env, VIEWER), FEATURE), 'FORBIDDEN');
  });

  it('hides internal comments from partners', async () => {
    const env = testEnv();
    const made = await createRequest(ctxOf(env, PARTNER), FEATURE);
    await addComment(ctxOf(env, OWNER), made.id, { body: 'Ghi chú nội bộ', internal: true });
    await addComment(ctxOf(env, PARTNER), made.id, { body: 'Cố gắng nội bộ', internal: true });
    const seenByPartner = await getRequest(ctxOf(env, PARTNER), made.id);
    expect(seenByPartner.comments.map((c) => c.body)).toEqual(['Cố gắng nội bộ']);
    expect((await getRequest(ctxOf(env, AGENT), made.id)).comments).toHaveLength(2);
  });

  it('lists by status and text', async () => {
    const env = testEnv(); const partner = ctxOf(env, PARTNER);
    const a = await createRequest(partner, FEATURE);
    await createRequest(partner, { ...FEATURE, title: 'Đổi màu nút thanh toán trên PDA' });
    await act(ctxOf(env, OWNER), a.id, 'approve');
    expect(await listRequests(partner, { status: ['approved'] })).toHaveLength(1);
    expect(await listRequests(partner, { q: 'thanh toán' })).toHaveLength(1);
    expect(await listRequests(partner, {})).toHaveLength(2);
  });
});

describe('tasks and cost', () => {
  it('tracks tasks, prices labor at the hourly rate and keeps partners out', async () => {
    const env = testEnv(); const agent = ctxOf(env, AGENT); const partner = ctxOf(env, PARTNER);
    const made = await createRequest(agent, FEATURE, { ownerDirect: true });
    await rejects(addTask(partner, made.id, { title: 'Việc của đối tác' }), 'FORBIDDEN');
    const withTask = await addTask(agent, made.id, { title: 'Thêm tùy chọn in', estimate_hours: 2 });
    const task = withTask.tasks[0]!;
    await rejects(updateTask(agent, task.id, { status: 'cancelled' }), 'INVALID');
    expect((await updateTask(agent, task.id, { status: 'done' })).tasks[0]!.status).toBe('done');
    await updateDelivery(agent, made.id, { estimate_hours: 3, planned_date: '2026-11-20' });
    await logWork(agent, { request_id: made.id, kind: 'labor', description: 'Làm và kiểm thử', hours: 1.5, month: '2026-11' });
    await rejects(logWork(partner, { request_id: made.id, kind: 'labor', description: 'x', hours: 1 }), 'FORBIDDEN');
    const detail = await getRequest(partner, made.id);
    expect(detail.work_logs[0]).toMatchObject({ hours: 1.5, amount_vnd: 525000 });
    expect(detail.estimate_hours).toBe(3);
  });

  it('stores the monthly statement and serves it with the logged work', async () => {
    const env = testEnv();
    await ingestStatement(env, {
      month: '2026-11', closed: false, total_vnd: 4847841, assumptions: { owner_hourly_vnd: 600000 },
      projects: [{ id: 'pad-order', name: 'PDA Order', lines: [], total_vnd: 1000000 }],
    });
    await ingestStatement(env, { month: '2026-11', closed: true, total_vnd: 5000000, projects: [], assumptions: { owner_hourly_vnd: 600000 } });
    const made = await createRequest(ctxOf(env, AGENT), FEATURE, { ownerDirect: true });
    await logWork(ctxOf(env, AGENT), { request_id: made.id, kind: 'labor', description: 'Làm tính năng', hours: 2, month: '2026-11' });
    const month = await getCostMonth(ctxOf(env, PARTNER), '2026-11') as { statement: { total_vnd: number }; work_logs: { amount_vnd: number }[] };
    expect(month.statement.total_vnd).toBe(5000000);
    expect(month.work_logs[0]!.amount_vnd).toBe(1200000);
    await expect(ingestStatement(env, { month: 'bad' })).rejects.toMatchObject({ code: 'INVALID' });
  });
});

describe('attachments', () => {
  const png = () => new File([new Uint8Array([137, 80, 78, 71])], 'man-hinh.png', { type: 'image/png' });
  it('attaches reply files to the answer and blocks unsafe types', async () => {
    const env = testEnv(); const partner = ctxOf(env, PARTNER);
    const made = await createRequest(partner, FEATURE);
    const direct = await uploadAttachment(partner, made.id, png(), false);
    expect((await getRequest(partner, made.id)).attachments.map((a) => a.id)).toEqual([direct.id]);
    await rejects(uploadAttachment(partner, made.id, new File(['x'], 'run.exe'), false), 'INVALID');

    await act(ctxOf(env, OWNER), made.id, 'request_info', { note: 'Gửi thêm ảnh phiếu mẫu.' });
    const draft = await uploadAttachment(partner, made.id, png(), true);
    expect((await getRequest(partner, made.id)).attachments).toHaveLength(1);
    const answered = await act(partner, made.id, 'resubmit', { note: 'Ảnh mẫu đính kèm.', attachment_ids: [draft.id] });
    const answer = answered.comments.at(-1)!;
    expect(answered.attachments.find((a) => a.id === draft.id)?.comment_id).toBe(answer.id);
    const served = await openAttachment(partner, draft.id, false);
    expect(served.headers.get('Content-Type')).toBe('image/png');
    expect(served.headers.get('X-Content-Type-Options')).toBe('nosniff');
  });
  it('does not let another partner claim someone else\'s draft', async () => {
    const env = testEnv(); const partner = ctxOf(env, PARTNER);
    const made = await createRequest(partner, FEATURE);
    const draft = await uploadAttachment(partner, made.id, png(), true);
    const after = await addComment(ctxOf(env, OTHER_PARTNER), made.id, { body: 'Lấy tệp', attachment_ids: [draft.id] });
    expect(after.attachments).toHaveLength(0);
  });
});

describe('self-check and waiting', () => {
  const SOLUTION = { solution: 'Thêm tùy chọn in một phiếu cho mỗi món.', result: 'Đã chạy trên hệ thống thật.' };
  const started = async () => {
    const env = testEnv();
    const agent = ctxOf(env, AGENT);
    const made = await createRequest(agent, FEATURE, { ownerDirect: true });
    await act(agent, made.id, 'start');
    return { env, agent, id: made.id };
  };

  it('closes a delivery the team checked itself when nothing is left for the partner', async () => {
    const { agent, id } = await started();
    await rejects(act(agent, id, 'deliver', { ...SOLUTION, verification: 'ok' }), 'INVALID');
    const done = await act(agent, id, 'deliver', { ...SOLUTION, verification: 'Mở https://pos.example.com/settings/printers, bật tùy chọn, in thử: ra đủ phiếu từng món.' + COVERS });
    expect(done.status).toBe('accepted');
    expect(done.closed_at).not.toBeNull();
    expect(done).toMatchObject({ self_checked: true, partner_check_needed: false });
  });

  it('waits for the partner only when something is theirs alone to check', async () => {
    const { env, agent, id } = await started();
    const waiting = await act(agent, id, 'deliver', {
      ...SOLUTION, verification: 'Nơi kiểm tra: máy in ảo trên máy dev. Đã in thử, ra đủ phiếu.' + COVERS, partner_check: 'In thử một order trên máy in bếp thật tại nhà hàng.',
    });
    expect(waiting.status).toBe('delivered');
    expect(waiting.partner_check).toContain('máy in bếp thật');
    expect((await act(ctxOf(env, PARTNER), id, 'accept')).status).toBe('accepted');
  });

  it('lets the team check a delivery that is already waiting', async () => {
    const { env, agent, id } = await started();
    expect((await act(agent, id, 'deliver', SOLUTION)).status).toBe('delivered');
    await rejects(confirmDelivery(ctxOf(env, PARTNER), id, { verification: 'Nơi kiểm tra: pos.example.com. Đã kiểm tra đầy đủ.' }), 'FORBIDDEN');
    await rejects(confirmDelivery(agent, id, {}), 'INVALID');
    const kept = await confirmDelivery(agent, id, {
      verification: 'Nơi kiểm tra: máy in ảo trên máy dev, ra đủ phiếu.' + COVERS, partner_check: 'In thử trên máy in bếp thật tại nhà hàng.',
    });
    expect(kept.status).toBe('delivered');
    await env.DB.prepare("UPDATE requests SET waiting_on = 'owner', waiting_note = 'AI kiểm tra nghiệm thu: chờ chủ dự án' WHERE id = ?").bind(id).run();
    const done = await confirmDelivery(agent, id, { verification: 'Nơi kiểm tra: máy in thật qua agent tại chỗ, ra đủ phiếu từng món.' + COVERS });
    expect(done.status).toBe('accepted');
    expect(await env.DB.prepare('SELECT waiting_on, waiting_note FROM requests WHERE id = ?').bind(id).first()).toEqual({ waiting_on: '', waiting_note: '' });
    expect(done.partner_check).toBe('');
    await rejects(confirmDelivery(agent, id, { verification: 'Nơi kiểm tra: pos.example.com, kiểm tra lần nữa cho chắc.' }), 'WRONG_STATUS');
  });

  it('frees its files and the siblings that yielded when work parks for long (RT-0503)', async () => {
    const { env, agent, id } = await started();
    const waiter = (await createRequest(agent, FEATURE, { ownerDirect: true })).id;
    await act(agent, waiter, 'start');
    const db = env.DB;
    await db.prepare(`INSERT INTO work_scopes (request_id, project_id, paths, declared_at) SELECT id, project_id, '["src/x.ts"]', '2026-11-21T00:00:00Z' FROM requests WHERE id = ?`).bind(id).run();
    await db.prepare(`UPDATE requests SET waiting_on = 'hub', waiting_note = '[chờ phiên song song] src/x.ts', waiting_blocked_by = ? WHERE id = ?`).bind(id, waiter).run();
    // A short schedule (the dispatcher's working marker) still holds the files.
    await setWaiting(agent, id, { waiting_on: 'scheduled', note: 'Phiên AI trên cloud đang làm.', resume_at: new Date(Date.now() + 2 * 3600_000).toISOString() });
    expect(await db.prepare('SELECT COUNT(*) AS n FROM work_scopes WHERE request_id = ?').bind(id).first('n')).toBe(1);
    expect((await getRequest(agent, waiter)).waiting_on).toBe('hub');
    // Observing for a day after merge edits nothing: the files go free and the waiter is due now.
    await setWaiting(agent, id, { waiting_on: 'scheduled', note: 'Theo dõi một ngày sau khi merge.', resume_at: new Date(Date.now() + 24 * 3600_000).toISOString() });
    expect(await db.prepare('SELECT COUNT(*) AS n FROM work_scopes WHERE request_id = ?').bind(id).first('n')).toBe(0);
    expect(await getRequest(agent, waiter)).toMatchObject({ waiting_on: 'scheduled', waiting_blocked_by: null });
  });

  it('shows who blocked work waits on and clears it when the work moves', async () => {
    const { env, agent, id } = await started();
    await rejects(setWaiting(agent, id, { waiting_on: 'someone', note: 'Chờ một ai đó trả lời.' }), 'INVALID');
    await rejects(setWaiting(agent, id, { waiting_on: 'owner', note: 'ngắn' }), 'INVALID');
    // The owner is only asked when there is a real choice to make: no options, no owner wait.
    await rejects(setWaiting(agent, id, { waiting_on: 'owner', note: 'Chờ chủ dự án duyệt phát hành bản mới.' }), 'INVALID');
    const blocked = await setWaiting(agent, id, { waiting_on: 'owner', note: 'Chờ chủ dự án duyệt phát hành bản mới.', options: ['Duyệt phát hành', 'Chưa phát hành'] });
    expect(blocked).toMatchObject({ status: 'in_progress', waiting_on: 'owner' });
    expect((await listRequests(agent, {}))[0]).toMatchObject({ waiting_on: 'owner', waiting_note: 'Chờ chủ dự án duyệt phát hành bản mới.' });
    await rejects(setWaiting(agent, id, { waiting_on: 'scheduled', note: 'Chờ cửa hàng duyệt bản mới.', resume_at: '2020-01-01T00:00:00Z' }), 'INVALID');
    await rejects(setWaiting(agent, id, { waiting_on: 'scheduled', note: 'Chờ cửa hàng duyệt bản mới.' }), 'INVALID');
    await rejects(setWaiting(agent, id, { waiting_on: 'external', note: 'Chờ cửa hàng duyệt bản mới.' }), 'INVALID');
    const timed = await setWaiting(agent, id, { waiting_on: 'scheduled', note: 'Chờ cửa hàng duyệt bản mới.', resume_at: new Date(Date.now() + 3600_000).toISOString() });
    expect(timed.waiting_until).not.toBe('');
    // A wait on a person carries no clock: only their answer hands the request back.
    const asked = await setWaiting(agent, id, { waiting_on: 'owner', note: 'Cần chủ dự án chọn phương án A hay B.', options: ['Phương án A', 'Phương án B'], resume_at: new Date(Date.now() + 3600_000).toISOString() });
    expect(asked.waiting_until).toBe('');
    expect((await addComment(agent, id, { body: 'Ghi chú thêm của AI.' })).waiting_until).toBe('');
    const before = Date.now();
    const answered = await addComment(ctxOf(env, OWNER), id, { body: 'Chọn phương án A.' });
    // Once answered, the request no longer reads "waiting for the owner": it is a due schedule for the AI.
    expect(answered).toMatchObject({ waiting_on: 'scheduled', waiting_options: [] });
    expect(answered.waiting_note).toContain('Chọn phương án A.');
    expect(Date.parse(answered.waiting_until)).toBeLessThanOrEqual(Date.now());
    expect(Date.parse(answered.waiting_until)).toBeGreaterThanOrEqual(before - 1000);
    const resumed = await setWaiting(agent, id, { waiting_on: '' });
    // A choice question carries its answers; one tap records the answer and hands the request back.
    await rejects(setWaiting(agent, id, { waiting_on: 'owner', note: 'Phát hành ngay hay chờ sáng mai?', options: ['Chỉ một'] }), 'INVALID');
    const choice = await setWaiting(agent, id, { waiting_on: 'owner', note: 'Phát hành ngay hay chờ sáng mai?', options: ['Phát hành ngay', 'Chờ sáng mai'] });
    expect(choice.waiting_options).toEqual(['Phát hành ngay', 'Chờ sáng mai']);
    await rejects(answerOption(ctxOf(env, PARTNER), id, 0), 'FORBIDDEN');
    await rejects(answerOption(ctxOf(env, OWNER), id, 5), 'INVALID');
    const picked = await answerOption(ctxOf(env, OWNER), id, 1);
    expect(picked.waiting_options).toEqual([]);
    expect(picked.waiting_until).not.toBe('');
    expect(picked.comments.at(-1)?.body).toBe('Chọn: Chờ sáng mai');
    await rejects(answerOption(ctxOf(env, OWNER), id, 0), 'WRONG_STATUS');
    await rejects(saveHandoff(agent, id, { remaining: 'ngắn' }), 'INVALID');
    const noted = await saveHandoff(agent, id, { done: 'Đã dựng bản mới.', remaining: 'Phát hành sáng mai theo câu trả lời, nhánh release.' });
    expect(noted.handoff_note).toContain('Còn lại: Phát hành sáng mai');
    expect((await getRequest(ctxOf(env, PARTNER), id)).handoff_note).toBe('');
    await setWaiting(agent, id, { waiting_on: '' });
    expect(resumed).toMatchObject({ waiting_on: '', waiting_until: '' });
    await setWaiting(agent, id, { waiting_on: 'scheduled', note: 'Chờ cửa hàng ứng dụng duyệt bản mới.', resume_at: new Date(Date.now() + 3600_000).toISOString() });
    const done = await act(agent, id, 'deliver', { ...SOLUTION, verification: 'Mở apps.example.com/app: bản mới đã có trên cửa hàng, cài và mở được.' + COVERS });
    expect(done).toMatchObject({ status: 'accepted', waiting_on: '' });
  });

  it('parks work on a missing hub capability and resumes it when that request is delivered', async () => {
    const { agent, id } = await started();
    const builder = await createRequest(agent, { ...FEATURE, title: 'Bổ sung công cụ kiểm tra máy in cho AI hub' }, { ownerDirect: true });
    await act(agent, builder.id, 'start');
    await rejects(setWaiting(agent, id, { waiting_on: 'hub', note: 'Hub chưa có công cụ kiểm tra máy in.' }), 'INVALID');
    await rejects(setWaiting(agent, id, { waiting_on: 'hub', note: 'Hub chưa có công cụ kiểm tra máy in.', blocked_by: requestCode(id) }), 'INVALID');
    await rejects(setWaiting(agent, id, { waiting_on: 'hub', note: 'Hub chưa có công cụ kiểm tra máy in.', blocked_by: 'RT-9999' }), 'INVALID');
    const parked = await setWaiting(agent, id, { waiting_on: 'hub', note: 'Hub chưa có công cụ kiểm tra máy in.', blocked_by: requestCode(builder.id) });
    expect(parked).toMatchObject({ waiting_on: 'hub', waiting_until: '', waiting_blocked_by: { id: builder.id, status: 'in_progress' } });
    const row = (await listRequests(agent, {})).find((r) => r.id === id);
    expect(row?.waiting_blocked_by?.code).toBe(requestCode(builder.id));
    await act(agent, builder.id, 'deliver', { ...SOLUTION, verification: 'Nơi kiểm tra: rt.example.com, công cụ kiểm tra máy in trả kết quả đúng.' + COVERS });
    const resumed = await getRequest(agent, id);
    // A due schedule, so the cloud dispatcher takes it again (it never takes a hub wait).
    expect(resumed).toMatchObject({ waiting_on: 'scheduled', waiting_blocked_by: null });
    expect(resumed.waiting_note).toContain('phần đang chờ đã xong');
    // RT-1598: the auto-unblock answer is a machine's, never a person's touch (it used to carry the deliverer's name).
    expect(resumed.events.find((e) => e.kind === 'answered')).toMatchObject({ actor: 'Hệ thống (mở khoá tự động)', actor_kind: 'owner' });
    expect(Date.parse(resumed.waiting_until)).toBeLessThanOrEqual(Date.now());
    await rejects(setWaiting(agent, id, { waiting_on: 'hub', note: 'Hub chưa có công cụ kiểm tra máy in.', blocked_by: requestCode(builder.id) }), 'INVALID');
  });

  it('turns a hub wait into a task on the builder and resumes the waiter when that task is done', async () => {
    const { agent, id } = await started();
    const builder = await createRequest(agent, { ...FEATURE, title: 'Bổ sung công cụ kiểm tra máy in cho AI hub' }, { ownerDirect: true });
    await act(agent, builder.id, 'start');
    await setWaiting(agent, builder.id, { waiting_on: 'scheduled', note: 'Chờ bản agent mới chạy ổn định.', resume_at: new Date(Date.now() + 3600_000).toISOString() });
    await setWaiting(agent, id, { waiting_on: 'hub', note: 'Hub chưa có công cụ kiểm tra máy in.', blocked_by: requestCode(builder.id) });
    await setWaiting(agent, id, { waiting_on: 'hub', note: 'Hub chưa có công cụ kiểm tra máy in, cần cả khay giấy.', blocked_by: requestCode(builder.id) });
    const built = await getRequest(agent, builder.id);
    const linked = built.tasks.filter((t) => t.title.startsWith(`Năng lực cho ${requestCode(id)}`));
    expect(linked).toHaveLength(1);
    expect(linked[0].title).toContain('khay giấy');
    expect(Date.parse(built.waiting_until)).toBeLessThanOrEqual(Date.now()); // the scheduled builder is due now
    await updateTask(agent, linked[0].id, { status: 'done' });
    const resumed = await getRequest(agent, id);
    expect(resumed).toMatchObject({ waiting_on: 'scheduled', waiting_blocked_by: null });
    expect(Date.parse(resumed.waiting_until)).toBeLessThanOrEqual(Date.now());
    expect(resumed.events.some((e) => e.kind === 'answered' && e.detail.includes('xong'))).toBe(true);
    expect(resumed.events.find((e) => e.kind === 'answered')?.actor).toBe('Hệ thống (mở khoá tự động)');
  });

  it('refuses a self-check that does not say where it was checked', async () => {
    const { agent, id } = await started();
    await rejects(act(agent, id, 'deliver', { ...SOLUTION, verification: 'Đã kiểm tra kỹ toàn bộ chức năng, mọi thứ đều chạy tốt.' }), 'INVALID');
    await rejects(act(agent, id, 'deliver', { ...SOLUTION, verification: 'pos.example.com ok' }), 'INVALID');
    expect((await getRequest(agent, id)).status).toBe('in_progress');
  });

  it('draws self-closed requests for a cross-check that a person passes or fails', async () => {
    const env = testEnv({ AUDIT_ONE_IN: '1' });
    const agent = ctxOf(env, AGENT);
    const VERIFIED = { ...SOLUTION, verification: 'Mở https://pos.example.com/orders/12: in ra 1 phiếu tổng và 3 phiếu món.' + COVERS };
    const first = await createRequest(agent, FEATURE, { ownerDirect: true });
    await act(agent, first.id, 'start');
    const closed = await act(agent, first.id, 'deliver', VERIFIED);
    expect(closed).toMatchObject({ status: 'accepted', audit: 'pending' });
    await rejects(passAudit(agent, first.id), 'FORBIDDEN');
    const passed = await passAudit(ctxOf(env, PARTNER), first.id);
    expect(passed.audit).toBe('passed');
    expect(passed.events.some((event) => event.kind === 'audit')).toBe(true);
    await rejects(passAudit(ctxOf(env, OWNER), first.id), 'WRONG_STATUS');

    const second = await createRequest(agent, FEATURE, { ownerDirect: true });
    await act(agent, second.id, 'start');
    await act(agent, second.id, 'deliver', SOLUTION);
    expect((await confirmDelivery(agent, second.id, { verification: VERIFIED.verification })).audit).toBe('pending');
    const failed = await act(ctxOf(env, OWNER), second.id, 'reopen', { note: 'Phiếu món thứ ba không in ra.' });
    expect(failed).toMatchObject({ status: 'submitted', audit: 'failed' });
  });

  it('never draws a delivery that still waits for the partner', async () => {
    const env = testEnv({ AUDIT_ONE_IN: '1' });
    const agent = ctxOf(env, AGENT);
    const made = await createRequest(agent, FEATURE, { ownerDirect: true });
    await act(agent, made.id, 'start');
    const waiting = await act(agent, made.id, 'deliver', {
      ...SOLUTION, verification: 'Nơi kiểm tra: máy in ảo trên máy dev, ra đủ phiếu.' + COVERS, partner_check: 'In thử trên máy in bếp thật tại nhà hàng.',
    });
    expect(waiting).toMatchObject({ status: 'delivered', audit: '' });
  });
});

describe('organisation scope', () => {
  it('shows a partner only its own organisation; SR work stays off the bill', async () => {
    const env = testEnv();
    const owner = ctxOf(env, OWNER);
    const partner = ctxOf(env, PARTNER);
    const acme = await createRequest(owner, { ...FEATURE, project_id: 'pad-order' });
    const sr = await createRequest(owner, { ...FEATURE, title: 'Sao lưu nội bộ', project_id: 'site-backup' });

    expect((await listRequests(owner, {})).map((r) => r.id).sort()).toEqual([acme.id, sr.id].sort());
    expect((await listRequests(partner, {})).map((r) => r.id)).toEqual([acme.id]);
    await rejects(getRequest(partner, sr.id), 'NOT_FOUND');
    await rejects(getRequest(ctxOf(env, VIEWER), sr.id), 'NOT_FOUND');
    await rejects(createRequest(partner, { ...FEATURE, project_id: 'site-backup' }), 'INVALID');
    expect((await listProjects(partner)).map((p) => p.id)).toEqual(['pad-order']);
    expect((await listProjects(owner)).map((p) => p.id)).toEqual(['pad-order', 'site-backup']);

    const month = new Date().toISOString().slice(0, 7);
    await logWork(owner, { request_id: sr.id, kind: 'labor', description: 'Việc SR', hours: 2, amount_vnd: 1_000_000 });
    // RT-0391: the owner sees SR's own costs too; only the invoice stays on the billed organisation.
    const cost = await getCostMonth(owner, month);
    expect(cost.work_logs.some((log) => log.request_id === sr.id)).toBe(true);
    expect((await getCostMonth(owner, month, 'acme')).work_logs.some((log) => log.request_id === sr.id)).toBe(false);
  });
  it('does not open another organisation’s file by id', async () => {
    const env = testEnv();
    const owner = ctxOf(env, OWNER);
    const sr = await createRequest(owner, { ...FEATURE, project_id: 'site-backup' });
    const file = await uploadAttachment(owner, sr.id, new File([new Uint8Array([137, 80, 78, 71])], 'a.png', { type: 'image/png' }), false);
    await rejects(openAttachment(ctxOf(env, PARTNER), file.id, false), 'NOT_FOUND');
    expect((await openAttachment(owner, file.id, false)).status).toBe(200);
  });
});

describe('owner answering with "request info" (RT-0553)', () => {
  const ownerDirectStarted = async () => {
    const env = testEnv(); const agent = ctxOf(env, AGENT);
    const made = await createRequest(agent, FEATURE, { ownerDirect: true });
    await act(agent, made.id, 'start');
    return { env, agent, owner: ctxOf(env, OWNER), id: made.id };
  };

  it('takes the note as the reply on owner-direct work waiting with options (RT-0527)', async () => {
    const { owner, agent, id } = await ownerDirectStarted();
    await setWaiting(agent, id, { waiting_on: 'partner', note: 'Phần cũ để HUB tự xử lý hay chờ bên gửi?', options: ['HUB tự xử lý', 'Chờ bên gửi'] });
    const after = await act(owner, id, 'request_info', { note: 'HUB và agent mới tự xử lý phần cũ luôn' });
    expect(after).toMatchObject({ status: 'in_progress', resume_status: null, waiting_on: 'scheduled', waiting_options: [] });
    expect(Date.parse(after.waiting_until)).toBeLessThanOrEqual(Date.now());
    expect(after.waiting_note).toContain('HUB và agent mới tự xử lý phần cũ luôn');
    expect(after.comments.at(-1)).toMatchObject({ body: 'HUB và agent mới tự xử lý phần cũ luôn', kind: 'answer' });
    expect(after.events.some((event) => event.kind === 'answered' && event.detail.includes('ghi nhận là câu trả lời'))).toBe(true);
  });

  it('keeps owner-direct work out of needs_info even when nothing waits', async () => {
    const { owner, id } = await ownerDirectStarted();
    const after = await act(owner, id, 'request_info', { note: 'Nhớ kiểm cả bản Android nữa.' });
    expect(after).toMatchObject({ status: 'in_progress', waiting_on: '' });
    expect(after.comments.at(-1)?.body).toBe('Nhớ kiểm cả bản Android nữa.');
  });

  it('takes the note as the reply when partner work waits on the owner with options', async () => {
    const env = testEnv(); const owner = ctxOf(env, OWNER); const agent = ctxOf(env, AGENT);
    const made = await createRequest(ctxOf(env, PARTNER), FEATURE);
    await act(owner, made.id, 'approve');
    await act(agent, made.id, 'start');
    await setWaiting(agent, made.id, { waiting_on: 'owner', note: 'Phát hành ngay hay chờ sáng mai?', options: ['Phát hành ngay', 'Chờ sáng mai'] });
    const after = await act(owner, made.id, 'request_info', { note: 'Chờ sáng mai rồi phát hành.' });
    expect(after).toMatchObject({ status: 'in_progress', waiting_on: 'scheduled', waiting_options: [] });
  });

  it('still asks a partner requester when the partner is the one to answer', async () => {
    const env = testEnv(); const owner = ctxOf(env, OWNER); const partner = ctxOf(env, PARTNER); const agent = ctxOf(env, AGENT);
    const made = await createRequest(partner, FEATURE);
    await act(owner, made.id, 'approve');
    await act(agent, made.id, 'start');
    const asked = await act(owner, made.id, 'request_info', { note: 'Phiếu bếp in ở máy nào?' });
    expect(asked).toMatchObject({ status: 'needs_info', resume_status: 'in_progress' });
    expect((await act(partner, made.id, 'resubmit', { note: 'Máy in bếp nóng.' })).status).toBe('in_progress');
  });

  it('still asks the partner when partner work waits on the partner with options', async () => {
    const env = testEnv(); const owner = ctxOf(env, OWNER); const agent = ctxOf(env, AGENT);
    const made = await createRequest(ctxOf(env, PARTNER), FEATURE);
    await act(owner, made.id, 'approve');
    await act(agent, made.id, 'start');
    await setWaiting(agent, made.id, { waiting_on: 'partner', note: 'Bên gửi chọn máy in nào?', options: ['Máy in bếp', 'Máy in quầy'] });
    expect(await act(owner, made.id, 'request_info', { note: 'Nhờ bên gửi chọn máy in giúp.' })).toMatchObject({ status: 'needs_info', resume_status: 'in_progress' });
  });

  it('lets an AI owner-kind actor (pre-review) still park owner-direct work', async () => {
    const env = testEnv();
    const made = await createRequest(ctxOf(env, AGENT), FEATURE, { ownerDirect: true });
    const reviewer = ctxOf(env, { kind: 'owner', id: 'ai:triage', name: 'Trợ lý AI (sơ duyệt)', source: 'web' });
    expect((await act(reviewer, made.id, 'request_info', { note: 'Cần nêu dự án cụ thể.' })).status).toBe('needs_info');
  });
});

describe('free-text answer (RT-0553)', () => {
  it('records a typed answer on a wait and hands the request back', async () => {
    const env = testEnv(); const agent = ctxOf(env, AGENT); const owner = ctxOf(env, OWNER);
    const made = await createRequest(agent, FEATURE, { ownerDirect: true });
    await act(agent, made.id, 'start');
    await setWaiting(agent, made.id, { waiting_on: 'owner', note: 'Phát hành ngay hay chờ sáng mai?', options: ['Phát hành ngay', 'Chờ sáng mai'] });
    await rejects(answerText(ctxOf(env, PARTNER), made.id, 'Tối nay phát hành'), 'FORBIDDEN');
    await rejects(answerText(agent, made.id, 'Tối nay phát hành'), 'FORBIDDEN');
    await rejects(answerText(owner, made.id, '   '), 'INVALID');
    await rejects(answerText(owner, made.id, 'x'.repeat(5000)), 'INVALID');
    await rejects(answerText(owner, made.id, 42), 'INVALID');
    const answered = await answerText(owner, made.id, 'Phát hành tối nay sau 22h');
    expect(answered).toMatchObject({ status: 'in_progress', waiting_on: 'scheduled', waiting_options: [] });
    expect(answered.comments.at(-1)?.body).toBe('Trả lời: Phát hành tối nay sau 22h');
  });

  it('sends an intake question back with a typed answer', async () => {
    const env = testEnv(); const partner = ctxOf(env, PARTNER);
    const made = await createRequest(partner, FEATURE);
    const reviewer = ctxOf(env, { kind: 'owner', id: 'ai:triage', name: 'Trợ lý AI (sơ duyệt)', source: 'web' });
    await act(reviewer, made.id, 'request_info', { note: 'Chi nhánh nào bị ảnh hưởng?' });
    await env.DB.prepare('UPDATE requests SET waiting_options = ? WHERE id = ?').bind(JSON.stringify(['Chi nhánh 1', 'Tất cả']), made.id).run();
    await rejects(answerText(ctxOf(env, AGENT), made.id, 'Chi nhánh 2'), 'FORBIDDEN');
    const sent = await answerText(partner, made.id, 'Chỉ chi nhánh 2');
    expect(sent.status).toBe('submitted');
    expect(sent.comments.at(-1)).toMatchObject({ body: 'Trả lời: Chỉ chi nhánh 2', kind: 'answer' });
  });
});

describe('reply on a requester wait (RT-0873)', () => {
  async function parkedOnPartner() {
    const env = testEnv(); const agent = ctxOf(env, AGENT); const owner = ctxOf(env, OWNER);
    const made = await createRequest(ctxOf(env, PARTNER), FEATURE);
    await act(owner, made.id, 'approve');
    await act(agent, made.id, 'start');
    await setWaiting(agent, made.id, { waiting_on: 'partner', note: 'Máy KHO-CN173 mất kết nối, cần bật lại máy.' });
    return { env, agent, owner, id: made.id };
  }

  it('takes a typed answer without offered options, from the requester or the owner', async () => {
    const { env, agent, owner, id } = await parkedOnPartner();
    await rejects(answerText(agent, id, 'Đã bật máy'), 'FORBIDDEN');
    expect(await answerText(owner, id, 'Chi nhánh ngừng hoạt động, tắt cảnh báo')).toMatchObject({ waiting_on: 'scheduled', waiting_options: [] });
    const again = await parkedOnPartner();
    expect(await answerText(ctxOf(again.env, PARTNER), again.id, 'Đã bật máy')).toMatchObject({ waiting_on: 'scheduled' });
    expect(env).toBeDefined();
  });

  it('resumes on a public owner comment but not on an internal note', async () => {
    const { owner, id } = await parkedOnPartner();
    expect(await addComment(owner, id, { body: 'Ghi chú cho AI', internal: true })).toMatchObject({ waiting_on: 'partner' });
    expect(await addComment(owner, id, { body: 'KHO-CN173 ngừng hoạt động nên set disable' })).toMatchObject({ waiting_on: 'scheduled' });
  });

  it('refuses a typed answer when nobody is waited on', async () => {
    const env = testEnv(); const agent = ctxOf(env, AGENT);
    const made = await createRequest(agent, FEATURE, { ownerDirect: true });
    await act(agent, made.id, 'start');
    await rejects(answerText(ctxOf(env, OWNER), made.id, 'Làm tiếp'), 'WRONG_STATUS');
  });
});
