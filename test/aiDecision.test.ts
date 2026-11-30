import { describe, expect, it } from 'vitest';
import type { Triager } from '../src/ai/triager';
import type { Actor, Env } from '../src/env';
import { actionLabel, type TriageVerdict } from '../src/shared';
import { DEFAULT_POLICY, saveApprovalPolicy, type ApprovalPolicy } from '../src/services/approvalPolicy';
import { AI_DISCLOSURE, approvalNote, compliantPath, decideReject, excludedScope, rejectNote, type RejectGuard } from '../src/services/aiDecision';
import { decide } from '../src/services/autoApprove';
import type { Ctx } from '../src/services/context';
import type { Send } from '../src/services/ops';
import { createRequest, getRequest } from '../src/services/requests';
import { slipDays, tellSlips } from '../src/services/slipNotice';
import { runTriage } from '../src/services/triage';
import { act } from '../src/services/workflow';
import { FEATURE, OWNER, PARTNER, ctxOf, testEnv } from './d1';

const VERDICT: TriageVerdict = {
  summary: 'Bếp cần phiếu riêng cho từng món.', completeness: 'ready', questions: [],
  suggested_type: 'feature', suggested_priority: 'normal', suggested_severity: 'none', tier: 'standard', estimate_hours: 3,
  related: [], risks: '', recommendation: 'approve', reason: 'Yêu cầu rõ, có tiêu chí nghiệm thu.',
  duplicate_of: null, covers_more: false, compliance: 'ok', compliance_note: '', quick_answers: [],
  proposed_title: '', proposed_description: '', proposed_criteria: [], handling: 'code',
  owner_only: false, owner_only_reason: '', reject_ground: 'none', alternative: '',
};
const REJECT: TriageVerdict = {
  ...VERDICT, recommendation: 'reject', reject_ground: 'out_of_scope',
  reason: 'Yêu cầu thuộc phần mềm kế toán của bên khác, không thuộc dự án này.',
  alternative: 'Gửi yêu cầu cho nhà cung cấp phần mềm kế toán; dự án này có thể xuất file cho họ.',
};
const ON: ApprovalPolicy = { ...DEFAULT_POLICY, enabled: true };
const REQUEST = { id: 1, type: 'feature', title: FEATURE.title, description: FEATURE.description };
const GUARD: RejectGuard = { killSwitch: false, policyEnabled: true, appealed: false };
const CONCERN_NOTE = 'Lưu số điện thoại khách cần sự đồng ý.\nCách làm tuân thủ: thêm ô đồng ý trước khi lưu.\nLoại khỏi phạm vi: gửi tin quảng cáo.';

describe('conditional approval', () => {
  it('reads the compliant path and the cut scope from a compliance note', () => {
    expect(compliantPath(CONCERN_NOTE)).toBe('thêm ô đồng ý trước khi lưu.');
    expect(excludedScope(CONCERN_NOTE)).toBe('gửi tin quảng cáo.');
    expect(compliantPath('Chỉ có rủi ro.')).toBe('');
  });

  it('approves a concern with or without a compliant path (RT-0419), never a violation or an appeal', () => {
    expect(decide({ ...VERDICT, compliance: 'concern', compliance_note: CONCERN_NOTE }, REQUEST, ON)).toEqual({ approve: true, reasons: [] });
    expect(decide({ ...VERDICT, compliance: 'concern', compliance_note: 'Có rủi ro.' }, REQUEST, ON).approve).toBe(true);
    expect(decide({ ...VERDICT, compliance: 'violation', compliance_note: CONCERN_NOTE }, REQUEST, ON).approve).toBe(false);
    expect(decide(VERDICT, REQUEST, ON, true).reasons).toContain('người gửi đã đề nghị chủ dự án xem lại');
  });

  it('writes the decision, scope, cut, priority, date, next step and disclosure', () => {
    const note = approvalNote({ ...VERDICT, compliance: 'concern', compliance_note: CONCERN_NOTE }, { ...REQUEST, planned_date: '2026-11-25' }, 'AI tự duyệt.');
    expect(note).toContain('Quyết định: duyệt kèm điều kiện tuân thủ.');
    expect(note).toContain('Phạm vi được làm: thêm ô đồng ý trước khi lưu.');
    expect(note).toContain('Loại khỏi phạm vi: gửi tin quảng cáo.');
    expect(note).toContain('Ngày dự kiến xong: 25/11/2026.');
    expect(note).toContain('Bạn cần làm gì:');
    expect(note).toContain(AI_DISCLOSURE);
    expect(note.length).toBeLessThanOrEqual(1450);
    expect(approvalNote(VERDICT, REQUEST, 'AI tự duyệt.')).toContain('Ngày dự kiến xong: sẽ báo bạn ngay khi xếp lịch.');
  });
});

describe('auto-reject: decideReject()', () => {
  it('rejects a sure reading with a ground, a reason and an alternative', () => {
    expect(decideReject(REJECT, REQUEST, GUARD)).toEqual({ approve: true, reasons: [] });
  });

  const holds: Array<[string, Partial<TriageVerdict>, Record<string, unknown>, Partial<RejectGuard>, RegExp]> = [
    ['not a reject', { recommendation: 'discuss' }, {}, {}, /không đề xuất từ chối/],
    ['no ground', { reject_ground: 'none' }, {}, {}, /căn cứ/],
    ['no alternative', { alternative: '' }, {}, {}, /cách làm thay thế/],
    ['owner only', { owner_only: true, owner_only_reason: 'liên quan hợp đồng' }, {}, {}, /hợp đồng/],
    ['sensitive word', {}, { title: 'Hoàn tiền cho khách' }, {}, /nhắc đến/],
    ['AI proposal', {}, { origin: 'ai_self' }, {}, /do AI tạo/],
    ['owner work', {}, { requester_email: 'owner-direct' }, {}, /chủ dự án/],
    ['appealed', {}, {}, { appealed: true }, /xem lại/],
    ['kill switch', {}, {}, { killSwitch: true }, /đang tắt/],
    ['policy off', {}, {}, { policyEnabled: false }, /chưa bật/],
  ];
  it.each(holds)('holds when %s', (_name, verdict, request, guard, reason) => {
    const decision = decideReject({ ...REJECT, ...verdict }, { ...REQUEST, ...request }, { ...GUARD, ...guard });
    expect(decision.approve).toBe(false);
    expect(decision.reasons.some((r) => reason.test(r))).toBe(true);
  });

  it('writes the reason, the ground, the alternative and how to appeal', () => {
    const note = rejectNote(REJECT);
    expect(note).toContain('Quyết định: chưa nhận yêu cầu này.');
    expect(note).toContain('Căn cứ: Nằm ngoài phạm vi của sản phẩm.');
    expect(note).toContain('Bạn có thể làm thay: Gửi yêu cầu cho nhà cung cấp');
    expect(note).toContain('Đề nghị chủ dự án xem lại');
    expect(actionLabel('reopen', 'rejected')).toBe('Đề nghị chủ dự án xem lại');
  });
});

interface Sent { to: string; text: string }

function mailEnv() {
  const sent: Sent[] = [];
  const env = testEnv({ EMAIL: { send: async (message: Sent) => { sent.push(message); } } as unknown as Env['EMAIL'], EMAIL_FROM: 'rt@rt.test' });
  (env.DB as unknown as { raw: { exec: (sql: string) => void } }).raw.exec(
    `INSERT INTO users (email, name, org, role, active, created_at) VALUES ('an@acme.example', 'An', 'acme', 'partner', 1, '2026-11-01T00:00:00.000Z')`,
  );
  const pending: Promise<unknown>[] = [];
  const as = (actor: Actor): Ctx => ({ env, actor, defer: (work) => { pending.push(work); } });
  const settle = async () => { await Promise.all(pending.splice(0)); };
  return { env, sent, as, settle };
}

describe('auto-reject in the pre-review, and the appeal', () => {
  const triager = (verdict: TriageVerdict): Triager => async () => ({ verdict, model: 'fake', inputTokens: 1, outputTokens: 1, costUsd: 0.01 });
  const send: Send = async () => undefined;

  it('rejects with grounds, mails the requester, and leaves an appealed request to the owner', async () => {
    const { env, sent, as, settle } = mailEnv();
    await saveApprovalPolicy(ctxOf(env, OWNER), 'pad-order', { enabled: true });
    const made = await createRequest(as(PARTNER), FEATURE);
    await settle();
    sent.length = 0;

    expect(await runTriage(env, Date.now(), triager(REJECT), send)).toMatchObject({ read: 1, rejected: 1, auto: 0 });
    await settle();
    const rejected = await getRequest(ctxOf(env, OWNER), made.id);
    expect(rejected).toMatchObject({ status: 'rejected', decided_by: 'Trợ lý AI (tự duyệt)' });
    expect(rejected.events.some((e) => e.kind === 'ai_auto_rejected')).toBe(true);
    // Per-change e-mail was dropped (owner 2026-11-23): the requester reads the outcome on the request page.
    expect(sent).toHaveLength(0);

    await act(as(PARTNER), made.id, 'reopen', { note: 'Phần này chúng tôi cần trong dự án, xin chủ dự án xem lại.' });
    await settle();
    expect((await getRequest(ctxOf(env, OWNER), made.id)).status).toBe('submitted');
    // Even a reading that would approve now leaves the decision to the owner.
    expect(await runTriage(env, Date.now(), triager(VERDICT), send)).toMatchObject({ read: 1, rejected: 0, auto: 0 });
    expect((await getRequest(ctxOf(env, OWNER), made.id)).status).toBe('submitted');
  });

  it('holds when the kill switch is off', async () => {
    const env = testEnv({ TRIAGE_AUTO_REJECT: '0' });
    await saveApprovalPolicy(ctxOf(env, OWNER), 'pad-order', { enabled: true });
    const made = await createRequest(ctxOf(env, PARTNER), FEATURE);
    expect(await runTriage(env, Date.now(), triager(REJECT), send)).toMatchObject({ rejected: 0 });
    expect((await getRequest(ctxOf(env, OWNER), made.id)).status).toBe('submitted');
  });
});

describe('planned-date slip e-mails', () => {
  it('counts only later dates', () => {
    expect(slipDays('2026-11-20', '2026-11-23')).toBe(3);
    expect(slipDays('2026-11-23', '2026-11-20')).toBe(0);
    expect(slipDays(null, '2026-11-20')).toBe(0);
  });

  it('records a first date silently, mails a slip once, and ignores small moves', async () => {
    const { env, sent, as, settle } = mailEnv();
    const made = await createRequest(as(PARTNER), FEATURE);
    await act(as(OWNER), made.id, 'approve');
    await settle();
    sent.length = 0;
    const ctx = as(OWNER);
    const told = () => (env.DB as unknown as { raw: { prepare: (s: string) => { get: (...a: unknown[]) => { t: string | null } } } }).raw
      .prepare('SELECT told_planned_date AS t FROM requests WHERE id = ?').get(made.id).t;

    expect(await tellSlips(ctx, [{ id: made.id, status: 'approved', told: null, next: '2026-11-20' }], 2, 'x')).toBe(0);
    expect(told()).toBe('2026-11-20');
    expect(await tellSlips(ctx, [{ id: made.id, status: 'approved', told: '2026-11-20', next: '2026-11-21' }], 2, 'x')).toBe(0);
    expect(told()).toBe('2026-11-20');
    expect(await tellSlips(ctx, [{ id: made.id, status: 'approved', told: '2026-11-20', next: '2026-11-24' }], 2, 'việc gấp chen trước.')).toBe(1);
    await settle();
    expect(told()).toBe('2026-11-24');
    expect(sent).toHaveLength(0);
    expect(await tellSlips(ctx, [{ id: made.id, status: 'delivered', told: '2026-11-24', next: '2026-11-30' }], 2, 'x')).toBe(0);
  });
});
