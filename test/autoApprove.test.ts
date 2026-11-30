import { describe, expect, it } from 'vitest';
import type { Triager } from '../src/ai/triager';
import type { TriageVerdict } from '../src/shared';
import { DEFAULT_POLICY, getApprovalPolicy, policyFor, saveApprovalPolicy, type ApprovalPolicy } from '../src/services/approvalPolicy';
import { decide, decideGrant, destructiveWord, reconsiderHeld, sensitiveWord } from '../src/services/autoApprove';
import type { Send } from '../src/services/ops';
import { fileProposal } from '../src/services/aiLoop';
import { createRequest, getRequest } from '../src/services/requests';
import { runTriage } from '../src/services/triage';
import { AGENT, FEATURE, OWNER, PARTNER, ctxOf, testEnv } from './d1';

const VERDICT: TriageVerdict = {
  summary: 'Bếp cần phiếu riêng cho từng món.', completeness: 'ready', questions: [],
  suggested_type: 'feature', suggested_priority: 'normal', suggested_severity: 'none', tier: 'standard', estimate_hours: 3,
  related: [], risks: '', recommendation: 'approve', reason: 'Yêu cầu rõ, có tiêu chí nghiệm thu.',
  duplicate_of: null, covers_more: false, compliance: 'ok', compliance_note: '', quick_answers: [],
  proposed_title: '', proposed_description: '', proposed_criteria: [], handling: 'code',
  owner_only: false, owner_only_reason: '',
};
const ON: ApprovalPolicy = { ...DEFAULT_POLICY, enabled: true };
const OFF: ApprovalPolicy = { ...DEFAULT_POLICY, enabled: false };
const REQUEST = { id: 1, type: 'feature', title: FEATURE.title, description: FEATURE.description };

describe('auto-approval policy: decide()', () => {
  it('approves a clean routine request under an enabled policy', () => {
    expect(decide(VERDICT, REQUEST, ON)).toEqual({ approve: true, reasons: [] });
  });

  // RT-0419: only what is truly concerning waits for the owner.
  const holds: Array<[string, Partial<TriageVerdict>, Partial<ApprovalPolicy>, Record<string, unknown>, RegExp]> = [
    ['the reading rejects it', { recommendation: 'reject' }, {}, {}, /AI đề xuất: nên từ chối/],
    ['information is missing', { completeness: 'blocked' }, {}, {}, /thiếu thông tin/],
    ['compliance violation', { compliance: 'violation' }, {}, {}, /vi phạm/],
    ['possible duplicate', { duplicate_of: 7 }, {}, {}, /trùng RT-/],
    ['tier removed from the policy', {}, { tiers: ['simple'] }, {}, /độ khó "trung bình"/],
    ['estimate over the 40-hour default', { estimate_hours: 41 }, {}, {}, /quá 40 giờ/],
    ['estimate over a tighter limit', {}, { max_hours: 2 }, {}, /quá 2 giờ/],
    ['excluded request type', {}, { exclude_types: ['feature'] }, {}, /loại "Tính năng mới"|loại "/],
    ['excluded suggested type', { suggested_type: 'data' }, { exclude_types: ['data'] }, {}, /loại "/],
    ['owner_only from the model', { owner_only: true, owner_only_reason: 'liên quan phân quyền' }, {}, {}, /^liên quan phân quyền$/],
    ['owner_only without a reason', { owner_only: true }, {}, {}, /việc cần chủ dự án quyết/],
    ['keyword in the title', {}, {}, { title: 'Sửa lỗi thanh toán bằng thẻ' }, /"thanh toán"/],
    ['keyword in the description (old spelling)', {}, {}, { description: '<p>Xóa hàng loạt khách cũ</p>' }, /"xoá hàng loạt"/],
    ['English keyword', {}, {}, { title: 'Rotate the admin password' }, /"password"/],
    ['disabled project', {}, { enabled: false }, {}, /chưa bật AI tự duyệt/],
  ];
  const goes: Array<[string, Partial<TriageVerdict>, Record<string, unknown>]> = [
    ['the reading says discuss', { recommendation: 'discuss' }, {}],
    ['the reading says ask', { recommendation: 'ask' }, {}],
    ['information has gaps', { completeness: 'gaps' }, {}],
    ['questions are open', { questions: ['Máy in nào?'] }, {}],
    ['compliance concern', { compliance: 'concern' }, {}],
    ['the work is hard', { tier: 'hard' }, {}],
    ['the estimate is 40 hours', { estimate_hours: 40 }, {}],
    ['there is no estimate', { estimate_hours: 0 }, {}],
    ['an old reading without owner_only', { owner_only: undefined }, {}],
    ['the AI proposed it for itself', {}, { origin: 'ai_self' }],
    ['it mentions deploy, price or invoices', {}, { title: 'Deploy bảng giá mới, in lại hoá đơn' }],
  ];
  it.each(goes)('approves when %s', (_name, verdict, request) => {
    expect(decide({ ...VERDICT, ...verdict }, { ...REQUEST, ...request }, ON)).toEqual({ approve: true, reasons: [] });
  });
  it.each(holds)('holds when %s', (_name, verdict, policy, request, reason) => {
    const decision = decide({ ...VERDICT, ...verdict }, { ...REQUEST, ...request }, { ...ON, ...policy });
    expect(decision.approve).toBe(false);
    expect(decision.reasons.some((r) => reason.test(r))).toBe(true);
  });

  it('puts the weightiest reason first and the switch last', () => {
    const decision = decide({ ...VERDICT, owner_only: true, owner_only_reason: 'liên quan giá bán', tier: 'hard' }, REQUEST, OFF);
    expect(decision.reasons[0]).toBe('liên quan giá bán');
    expect(decision.reasons.at(-1)).toBe('dự án chưa bật AI tự duyệt');
  });

  it('approves a request for access that is not destructive, whatever the project policy says', () => {
    const grant = { ...REQUEST, origin: 'ai_grant', title: 'Cấp cho trợ lý AI: read_print_history', description: 'Cần quyền đọc lịch sử in phiếu.' };
    expect(decideGrant({ ...VERDICT, owner_only: true, tier: 'hard' }, grant, false)).toEqual({ approve: true, reasons: [] });
    expect(decide({ ...VERDICT, owner_only: true }, grant, ON).approve).toBe(false);
  });

  const grantHolds: Array<[string, Partial<TriageVerdict>, string, boolean, RegExp]> = [
    ['it deletes data', {}, 'Cấp công cụ xóa phiếu cũ', false, /phá huỷ \("xoá"\)/],
    ['it deploys', {}, 'Grant deploy access', false, /"deploy"/],
    ['it touches money', {}, 'Quyền hoàn tiền cho khách', false, /"hoàn tiền"/],
    ['it would expose a password', {}, 'Cho xem mật khẩu quản trị', false, /"mật khẩu"/],
    ['compliance is in doubt', { compliance: 'concern' }, 'Quyền đọc báo cáo', false, /tuân thủ/],
    ['the reading rejects it', { recommendation: 'reject' }, 'Quyền đọc báo cáo', false, /từ chối/],
    ['the kill switch is on', {}, 'Quyền đọc báo cáo', true, /tắt trên toàn hệ thống/],
  ];
  it.each(grantHolds)('holds a request for access when %s', (_name, verdict, title, kill, reason) => {
    const decision = decideGrant({ ...VERDICT, ...verdict }, { ...REQUEST, origin: 'ai_grant', title, description: '' }, kill);
    expect(decision.approve).toBe(false);
    expect(decision.reasons.some((r) => reason.test(r))).toBe(true);
  });

  it('tells destructive words on whole words only', () => {
    expect(destructiveWord('Quyền đọc lịch sử in phiếu')).toBeNull();
    expect(destructiveWord('Công cụ đọc tiến độ')).toBeNull();
    expect(destructiveWord('Reset counters')).toBe('reset');
    expect(destructiveWord('Đọc nhật ký root cause và tóm tắt')).toBeNull();
    expect(destructiveWord('Give root access')).toBe('root access');
  });

  it('matches sensitive words on whole words only', () => {
    expect(sensitiveWord('Cập nhật bảng giá phòng')).toBeNull();
    expect(sensitiveWord('Cho nhân viên quyền xem báo cáo')).toBeNull();
    expect(sensitiveWord('Release notes page')).toBeNull();
    expect(sensitiveWord('Đổi mật khẩu')).toBe('mật khẩu');
    expect(sensitiveWord('Thêm hoàn tiền cho khách')).toBe('hoàn tiền');
    expect(sensitiveWord('Đổi phân quyền người dùng')).toBe('phân quyền người dùng');
    expect(sensitiveWord('Xóa dữ liệu khách cũ')).toBe('xoá dữ liệu');
    expect(sensitiveWord('Đổi màu nút in phiếu')).toBeNull();
  });

  it('is off everywhere under the kill switch, whatever the project says', async () => {
    const env = testEnv({ TRIAGE_AUTO_APPROVE: '0' });
    await saveApprovalPolicy(ctxOf(env, OWNER), 'pad-order', { enabled: true });
    const policy = await policyFor(env, 'pad-order');
    expect(policy.enabled).toBe(false);
    expect(decide(VERDICT, REQUEST, policy).approve).toBe(false);
    expect((await getApprovalPolicy(ctxOf(env, OWNER), 'pad-order')).globally_off).toBe(true);
  });
});

describe('approval policy API', () => {
  it('starts off with the defaults and saves only the fields given', async () => {
    const env = testEnv();
    const owner = ctxOf(env, OWNER);
    expect(await getApprovalPolicy(owner, 'pad-order')).toMatchObject({ enabled: true, tiers: ['simple', 'standard', 'hard'], max_hours: 40, exclude_types: [], updated_by: null });
    await saveApprovalPolicy(owner, 'pad-order', { enabled: true, max_hours: 4 });
    const saved = await saveApprovalPolicy(ctxOf(env, AGENT), 'pad-order', { exclude_types: ['bug'] });
    expect(saved).toMatchObject({ enabled: true, tiers: ['simple', 'standard', 'hard'], max_hours: 4, exclude_types: ['bug'], updated_by: AGENT.name });
  });

  it('refuses partners and bad input', async () => {
    const env = testEnv();
    await expect(getApprovalPolicy(ctxOf(env, PARTNER), 'pad-order')).rejects.toMatchObject({ status: 403 });
    await expect(saveApprovalPolicy(ctxOf(env, PARTNER), 'pad-order', { enabled: true })).rejects.toMatchObject({ status: 403 });
    const owner = ctxOf(env, OWNER);
    await expect(saveApprovalPolicy(owner, 'pad-order', { max_hours: 99 })).rejects.toMatchObject({ status: 400 });
    await expect(saveApprovalPolicy(owner, 'pad-order', { tiers: ['easy'] })).rejects.toMatchObject({ status: 400 });
    await expect(saveApprovalPolicy(owner, 'pad-order', { enabled: true, tiers: [] })).rejects.toMatchObject({ status: 400 });
    await expect(saveApprovalPolicy(owner, 'no-such', { enabled: true })).rejects.toMatchObject({ status: 404 });
  });
});

describe('auto-approval in the pre-review', () => {
  const triagerOf = (verdict: (brief: string) => Partial<TriageVerdict>): Triager => async (brief) => ({
    verdict: { ...VERDICT, ...verdict(brief.request) }, model: 'fake', inputTokens: 1, outputTokens: 1, costUsd: 0.01,
  });
  const sent: string[] = [];
  const send: Send = async (content) => { sent.push(content); };

  it('approves a qualifying request as the AI approver and holds a sensitive one with its reason', async () => {
    const env = testEnv();
    await saveApprovalPolicy(ctxOf(env, OWNER), 'pad-order', { enabled: true });
    const partner = ctxOf(env, PARTNER);
    const routine = await createRequest(partner, FEATURE);
    const money = await createRequest(partner, { ...FEATURE, title: 'Cho phép thanh toán chia đôi hoá đơn' });
    expect(await runTriage(env, Date.now(), triagerOf(() => ({})), send)).toMatchObject({ read: 2, auto: 1, fast: 0 });

    const approved = await getRequest(ctxOf(env, OWNER), routine.id);
    expect(approved).toMatchObject({ status: 'approved', decided_by: 'Trợ lý AI (tự duyệt)' });
    expect(approved.decision_note).toContain('Quyết định: duyệt.');
    expect(approved.decision_note).toContain('Bạn cần làm gì:');
    expect(approved.decision_note).toContain('trợ lý AI');
    expect(approved.events.find((e) => e.kind === 'ai_auto_approved')?.detail).toContain('3 giờ');
    expect((await getRequest(partner, routine.id)).events.some((e) => e.kind === 'ai_auto_approved')).toBe(false);

    const held = await getRequest(ctxOf(env, OWNER), money.id);
    expect(held.status).toBe('submitted');
    const row = (env.DB as unknown as { raw: { prepare: (sql: string) => { get: (...a: unknown[]) => Record<string, unknown> } } }).raw
      .prepare('SELECT auto_decision, owner_only FROM triage WHERE request_id = ?').get(money.id);
    expect(JSON.parse(String(row.auto_decision))).toMatchObject({ approve: false, reasons: ['nội dung nhắc đến "thanh toán"'] });
    expect(row.owner_only).toBe(0);
  });

  it('leaves everything with the owner while the project has turned it off', async () => {
    const env = testEnv();
    await saveApprovalPolicy(ctxOf(env, OWNER), 'pad-order', { enabled: false });
    const created = await createRequest(ctxOf(env, PARTNER), FEATURE);
    expect(await runTriage(env, Date.now(), triagerOf(() => ({})), send)).toMatchObject({ read: 1, auto: 0 });
    expect((await getRequest(ctxOf(env, OWNER), created.id)).status).toBe('submitted');
  });

  it('approves the AI\'s own request for access at high priority, even with the project policy off', async () => {
    const env = testEnv();
    const filed = await fileProposal(env, {
      project_id: 'pad-order', title: 'Cấp cho trợ lý AI: read_print_history', description: 'Trợ lý cần đọc lịch sử in phiếu để trả lời.',
      business_reason: 'Đỡ làm tay.', acceptance_criteria: 'Trợ lý đọc được lịch sử in.', owner_provides: 'Công cụ read_print_history', priority: 'normal',
    });
    // The reading would lower it to normal; a request for access keeps high.
    expect(await runTriage(env, Date.now(), triagerOf(() => ({ suggested_priority: 'normal', owner_only: true })), send)).toMatchObject({ read: 1, auto: 1 });
    const detail = await getRequest(ctxOf(env, OWNER), filed.id!);
    expect(detail).toMatchObject({ status: 'approved', priority: 'high', decided_by: 'Trợ lý AI (tự duyệt)' });
    expect(detail.decision_note).toContain('yêu cầu cấp quyền');
  });

  it('holds what the model marks for the owner', async () => {
    const env = testEnv();
    await saveApprovalPolicy(ctxOf(env, OWNER), 'pad-order', { enabled: true });
    const created = await createRequest(ctxOf(env, PARTNER), FEATURE);
    const triager = triagerOf(() => ({ owner_only: true, owner_only_reason: 'đổi cách phân quyền nhân viên bếp' }));
    expect(await runTriage(env, Date.now(), triager, send)).toMatchObject({ read: 1, auto: 0 });
    expect((await getRequest(ctxOf(env, OWNER), created.id)).status).toBe('submitted');
  });
});

describe('held requests decided again (RT-0419)', () => {
  it('approves a request held under the old rule and leaves a concerning one held, once', async () => {
    const env = testEnv();
    await saveApprovalPolicy(ctxOf(env, OWNER), 'pad-order', { enabled: false });
    const partner = ctxOf(env, PARTNER);
    const routine = await createRequest(partner, FEATURE);
    const money = await createRequest(partner, { ...FEATURE, title: 'Cho phép hoàn tiền cho khách' });
    const raw = (env.DB as unknown as { raw: { exec: (sql: string) => void } }).raw;
    await runTriage(env, Date.now(), async () => ({ verdict: { ...VERDICT, completeness: 'gaps' }, model: 'fake', inputTokens: 1, outputTokens: 1, costUsd: 0 }), async () => undefined);
    // Pretend both were held under the old rule (no rule version stored).
    raw.exec(`UPDATE triage SET auto_decision = '{"approve":false,"reasons":["còn điểm nên hỏi"]}'`);
    await saveApprovalPolicy(ctxOf(env, OWNER), 'pad-order', { enabled: true });
    expect(await reconsiderHeld(env)).toBe(1);
    expect((await getRequest(ctxOf(env, OWNER), routine.id)).status).toBe('approved');
    expect((await getRequest(ctxOf(env, OWNER), money.id)).status).toBe('submitted');
    expect(await reconsiderHeld(env)).toBe(0);
  });
});
