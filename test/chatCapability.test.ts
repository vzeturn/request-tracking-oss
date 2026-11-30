import { afterEach, describe, expect, it, vi } from 'vitest';
import { NO_CAPABILITY, type ChatAssistant, type ChatModelTurn } from '../src/ai/chat';
import type { Env } from '../src/env';
import type { Triager } from '../src/ai/triager';
import { STATUS_LABELS, type TriageVerdict } from '../src/shared';
import { fileProposal } from '../src/services/aiLoop';
import {
  CAPABILITY_LIMITS, CAPABILITY_READ_WORDS, CAPABILITY_RISK_WORDS, PARTNER_CAPABILITY_REPLY, capabilityRisk, capabilityRiskWord, confirmCapability,
  type CapabilityPending,
} from '../src/services/chatCapability';
import { runTriage } from '../src/services/triage';
import { CHAT_LIMITS, chatConfirm, chatTurn } from '../src/services/chatIntake';
import { createRequest } from '../src/services/requests';
import { act } from '../src/services/workflow';
import { FEATURE, OWNER, PARTNER, ctxOf, testEnv } from './d1';

const EMPTY: ChatModelTurn['draft'] = {
  project_id: '', type: null, title: '', priority: 'normal', severity: null, desired_date: '', description: '',
  business_reason: '', current_behavior: '', expected_behavior: '', steps_to_reproduce: '', acceptance_criteria: '',
  location: '', environment: '', affected_scope: '',
};

function asking(capability: Partial<ChatModelTurn['capability']>, reply = 'Mình sẽ tạo yêu cầu cấp quyền.'): ChatAssistant {
  return async () => ({
    turn: {
      reply, intent: 'request_capability', requested_action: '', ready: false, comment: { request_id: null, body: '' },
      capability: { ...NO_CAPABILITY, ...capability }, draft: EMPTY,
    },
    model: 'fake', costUsd: 0.002,
  });
}

const READ_ONLY = { project_id: 'pad-order', missing: ['công cụ đọc nhật ký đơn hàng (chỉ đọc)'], why: 'Để kiểm tra lỗi in bill.' };
const RISKY = { project_id: 'pad-order', missing: ['quyền ghi vào bảng đơn hàng trên production'], why: 'Sửa đơn lỗi.' };

type Row = Record<string, unknown>;
const rows = async (env: Env, sql: string, ...binds: unknown[]): Promise<Row[]> =>
  (await env.DB.prepare(sql).bind(...binds).all<Row>()).results;
const count = async (env: Env, sql: string, ...binds: unknown[]): Promise<number> =>
  Number((await env.DB.prepare(sql).bind(...binds).first<{ n: number }>())?.n ?? 0);
const grants = (env: Env) => rows(env, "SELECT * FROM requests WHERE origin = 'ai_grant' ORDER BY id");

async function blockedRequest(env: Env): Promise<number> {
  return (await createRequest(ctxOf(env, PARTNER), { ...FEATURE, priority: 'urgent' })).id;
}

afterEach(() => vi.restoreAllMocks());

const risk = (missing: string[], why = '', widens_access = false) => capabilityRisk({ missing, why, widens_access });

describe('chat capability requests: allowlist and risk words', () => {
  it('pins both lists', () => {
    expect(CAPABILITY_READ_WORDS).toEqual(['đọc', 'chỉ đọc', 'xem', 'tra cứu', 'liệt kê', 'theo dõi', 'read', 'read-only', 'readonly', 'view', 'list', 'get', 'inspect', 'lookup', 'look up']);
    expect(CAPABILITY_RISK_WORDS).toEqual(expect.arrayContaining(['write', 'ghi', 'admin', 'quản trị', 'xoá', 'delete', 'drop', 'purge',
      'reset', 'root', 'toàn quyền', 'secret', 'khoá bí mật', 'production write', 'rotate', 'revoke', 'cập nhật', 'chỉnh sửa', 'sửa',
      'update', 'edit', 'modify', 'insert', 'token', 'api key', 'khoá api', 'credential', 'chạy lệnh', 'execute', 'migration']));
  });

  it.each([
    'cập nhật trạng thái đơn', 'chỉnh sửa menu', 'sửa giá món', 'update order status', 'edit the menu', 'modify settings', 'insert rows',
    'token của MISA', 'api key Viettel', 'khoá API của Fly', 'credential SMTP', 'chạy lệnh trên máy chủ', 'execute a script', 'migration CSDL',
    'quyền ghi bảng đơn', 'admin console', 'xóa log cũ', 'khóa bí mật Fly', 'root', 'rotate the key', 'revoke old tokens',
  ])('"%s" needs the owner\'s click', (item) => {
    expect(risk([item])).not.toBe('');
    // Also with a read word next to it: a risk word wins.
    expect(risk([`xem và ${item}`])).not.toBe('');
  });

  it.each(['truy cập máy chủ', 'công cụ mới cho bếp'])('"%s" (no read word) needs the owner\'s click', (item) => {
    expect(risk([item])).toContain('chỉ đọc');
  });

  it('files without a click only read-only items with no risk word and no model flag', () => {
    expect(risk(['công cụ đọc nhật ký đơn hàng'])).toBe('');
    expect(risk(['xem báo cáo doanh thu theo ngày', 'list print jobs', 'inspect queue depth'])).toBe('');
    expect(risk(['xem báo cáo', 'quyền vào máy in'])).toContain('chỉ đọc');
    expect(risk(['xem báo cáo'], 'để sửa đơn lỗi')).toContain('sửa');
    expect(risk(['xem báo cáo'], '', true)).not.toBe('');
  });

  it('finds each risk word, both spellings of Vietnamese marks', () => {
    for (const word of CAPABILITY_RISK_WORDS) expect(capabilityRiskWord(`cần ${word} cho trợ lý`)).not.toBeNull();
    expect(capabilityRiskWord('quyền xóa log cũ')).toBe('xoá');
    expect(capabilityRiskWord('khóa bí mật của Fly')).toBe('khoá bí mật');
    expect(capabilityRiskWord('công cụ đọc nhật ký đơn hàng')).toBeNull();
    expect(capabilityRiskWord('xem số liệu báo cáo doanh thu theo ngày')).toBeNull();
    // Side effects other than writing need the owner too (review round 2).
    expect(risk(['xem và gửi email cho khách'])).not.toBe('');
    expect(capabilityRiskWord('đọc rồi deploy lên production')).not.toBeNull();
    // A word inside another word does not count.
    expect(capabilityRiskWord('rewrites history? no: rewritten')).toBeNull();
  });
});

describe('chat capability requests: owner, not risky (A1)', () => {
  it('files an approved ai_grant marked Gỡ chặn, with the chat source event and a comment on the blocked request', async () => {
    const env = testEnv();
    const blocked = await blockedRequest(env);
    const info = vi.spyOn(console, 'info');
    const out = await chatTurn(ctxOf(env, OWNER), { text: 'trợ lý thiếu công cụ đọc nhật ký đơn hàng nên RT kia bị chặn' },
      asking({ ...READ_ONLY, blocked_request_id: blocked }));
    const [grant] = await grants(env);
    expect(grant).toBeDefined();
    const code = `RT-${String(grant!.id).padStart(4, '0')}`;
    expect(grant).toMatchObject({ status: 'approved', unblocker: 1, project_id: 'pad-order', priority: 'urgent' });
    expect(String(grant!.title)).toBe('Cấp cho trợ lý AI: công cụ đọc nhật ký đơn hàng (chỉ đọc)');
    expect(String(grant!.description)).toContain(`/chat/${out.session_id}`);
    expect(out.capability).toMatchObject({ state: 'filed', request_id: grant!.id, risky: false, blocked_request_id: blocked });
    expect(out.reply).toContain(code);
    expect(out.reply).toContain('Gỡ chặn');
    expect(out.pending).toBeNull();
    expect(out.ready).toBe(false);

    const events = await rows(env, 'SELECT kind, detail, actor_kind FROM events WHERE request_id = ? ORDER BY id', grant!.id);
    expect(events.find((e) => e.kind === 'created_via_chat')).toMatchObject({ actor_kind: 'owner', detail: expect.stringContaining(`/chat/${out.session_id}`) });
    const comments = await rows(env, 'SELECT body FROM comments WHERE request_id = ?', blocked);
    expect(comments.map((c) => String(c.body)).join('\n')).toContain(`đang chờ ${code}`);
    expect(await count(env, "SELECT COUNT(*) AS n FROM chat_turns WHERE outcome = 'capability_filed'")).toBe(1);

    const logged = info.mock.calls.map((c) => String(c[0])).filter((l) => l.includes('"chat_capability"'));
    expect(logged).toHaveLength(1);
    expect(JSON.parse(logged[0]!)).toEqual({ event: 'chat_capability', actor: OWNER.id, session_id: out.session_id, outcome: 'filed', risky: false, request_id: grant!.id });
    expect(logged[0]).not.toContain('nhật ký');
  });

  it('points to an open request that already covers it and files nothing new', async () => {
    const env = testEnv();
    await chatTurn(ctxOf(env, OWNER), { text: 'thiếu công cụ đọc nhật ký' }, asking(READ_ONLY));
    const [first] = await grants(env);
    const again = await chatTurn(ctxOf(env, OWNER), { text: 'lại thiếu công cụ đọc nhật ký' }, asking(READ_ONLY));
    expect(await grants(env)).toHaveLength(1);
    expect(again.capability).toMatchObject({ state: 'duplicate', request_id: first!.id });
    expect(again.reply).toContain(`RT-${String(first!.id).padStart(4, '0')}`);
  });
});

describe('chat capability requests: risky waits for the owner (A2)', () => {
  it('creates nothing on the turn, then the owner click files and approves it as the owner', async () => {
    const env = testEnv();
    const blocked = await blockedRequest(env);
    const turn = await chatTurn(ctxOf(env, OWNER), { text: 'cho trợ lý quyền ghi đơn hàng' }, asking({ ...RISKY, blocked_request_id: blocked }));
    expect(await grants(env)).toHaveLength(0);
    expect(turn.capability).toMatchObject({ state: 'pending', risky: true, request_id: null, risk_reason: expect.stringContaining('ghi') });
    expect(turn.reply).toContain('Duyệt và tạo yêu cầu');

    const done = await chatConfirm(ctxOf(env, OWNER), { session_id: turn.session_id, action: 'request_capability' });
    const [grant] = await grants(env);
    expect(done.request.id).toBe(grant!.id);
    expect(done.capability).toMatchObject({ state: 'filed', request_id: grant!.id });
    expect(grant).toMatchObject({ status: 'approved', unblocker: 1, decided_by: OWNER.name, owner_hold: 1 });
    expect(done.capability?.status).toBe('approved');
    expect(String(grant!.decision_note)).toContain(`Chủ dự án duyệt trong chat AI (hội thoại #${turn.session_id})`);
    const kinds = (await rows(env, 'SELECT kind FROM events WHERE request_id = ? ORDER BY id', grant!.id)).map((e) => e.kind);
    expect(kinds).toEqual(expect.arrayContaining(['created_via_chat', 'action:approve']));
    expect((await rows(env, 'SELECT pending FROM chat_sessions WHERE id = ?', turn.session_id))[0]!.pending).toBe('');
    // A second click finds nothing to approve.
    await expect(chatConfirm(ctxOf(env, OWNER), { session_id: turn.session_id, action: 'request_capability' })).rejects.toMatchObject({ status: 400 });
  });

  it('marks it risky from the server word list even when the model says it does not widen access', async () => {
    const env = testEnv();
    const turn = await chatTurn(ctxOf(env, OWNER), { text: 'cần khoá' }, asking({ project_id: 'pad-order', missing: ['khóa bí mật Fly của dự án'], widens_access: false }));
    expect(turn.capability).toMatchObject({ state: 'pending', risky: true });
    expect(await grants(env)).toHaveLength(0);
  });

  it('honours the model flag on its own', async () => {
    const env = testEnv();
    const turn = await chatTurn(ctxOf(env, OWNER), { text: 'mở rộng' }, asking({ ...READ_ONLY, widens_access: true }));
    expect(turn.capability).toMatchObject({ state: 'pending', risky: true });
  });

  it('refuses a confirm by a partner and one with no stored pending, whatever the body says', async () => {
    const env = testEnv();
    const turn = await chatTurn(ctxOf(env, OWNER), { text: 'quyền ghi' }, asking(RISKY));
    // The partner cannot reach the owner's conversation, nor confirm a capability in their own.
    await expect(chatConfirm(ctxOf(env, PARTNER), { session_id: turn.session_id, action: 'request_capability' })).rejects.toMatchObject({ status: 404 });
    const own = await chatTurn(ctxOf(env, PARTNER), { text: 'quyền ghi' }, asking(RISKY));
    await expect(chatConfirm(ctxOf(env, PARTNER), { session_id: own.session_id, action: 'request_capability' })).rejects.toMatchObject({ status: 403 });
    // A forged body cannot replace the stored content, and a conversation without a pending has nothing to confirm.
    const plain = await chatTurn(ctxOf(env, OWNER), { text: 'chào' }, asking({}, 'Chào bạn'));
    await expect(chatConfirm(ctxOf(env, OWNER), {
      session_id: plain.session_id, action: 'request_capability', project_id: 'pad-order', missing: ['root'], widens_access: false,
    })).rejects.toMatchObject({ status: 400 });
    expect(await grants(env)).toHaveLength(0);
  });
});

describe('chat capability requests: partner (A3)', () => {
  it('never files a grant and keeps the reply and an ordinary draft', async () => {
    const env = testEnv();
    const out = await chatTurn(ctxOf(env, PARTNER), { text: 'trợ lý AI thiếu công cụ đọc nhật ký' }, asking(READ_ONLY, 'Bạn mô tả thêm nhé.'));
    expect(out.refused).toBe(false);
    expect(out.reply).toBe(PARTNER_CAPABILITY_REPLY);
    expect(out.reply).toContain('Chỉ chủ dự án');
    expect(out.pending).toBeNull();
    expect(out.capability).toBeUndefined();
    expect(await count(env, 'SELECT COUNT(*) AS n FROM requests')).toBe(0);
    expect((await rows(env, 'SELECT pending FROM chat_sessions WHERE id = ?', out.session_id))[0]!.pending).toBe('');
  });
});

describe('chat capability requests: validation and limits (A4)', () => {
  it('files nothing for a project the owner does not see or that does not exist', async () => {
    const env = testEnv();
    const out = await chatTurn(ctxOf(env, OWNER), { text: 'thiếu công cụ' }, asking({ ...READ_ONLY, project_id: 'made-up' }));
    expect(out.capability).toMatchObject({ state: 'invalid' });
    expect(out.reply).toContain('dự án');
    expect(await grants(env)).toHaveLength(0);
  });

  it('drops a made-up or closed blocked request instead of failing', async () => {
    const env = testEnv();
    const closed = await blockedRequest(env);
    await act(ctxOf(env, OWNER), closed, 'reject', { note: 'Không làm việc này.' });
    const out = await chatTurn(ctxOf(env, OWNER), { text: 'thiếu công cụ' }, asking({ ...READ_ONLY, blocked_request_id: 9999 }));
    expect(out.capability).toMatchObject({ state: 'filed', blocked_request_id: null });
    const second = await chatTurn(ctxOf(env, OWNER), { text: 'thiếu công cụ khác' },
      asking({ project_id: 'pad-order', missing: ['báo cáo tồn kho dạng xem'], blocked_request_id: closed }));
    expect(second.capability).toMatchObject({ state: 'filed', blocked_request_id: null });
    expect(await count(env, "SELECT COUNT(*) AS n FROM comments WHERE request_id = ? AND body LIKE '%đang chờ%'", closed)).toBe(0);
  });

  it('refuses an empty list and one over 10 items, and clips each item to 300 characters', async () => {
    const env = testEnv();
    const empty = await chatTurn(ctxOf(env, OWNER), { text: 'thiếu' }, asking({ project_id: 'pad-order', missing: ['  ', ''] }));
    expect(empty.capability).toMatchObject({ state: 'invalid' });
    const many = Array.from({ length: 11 }, (_, i) => `công cụ xem số ${i}`);
    const tooMany = await chatTurn(ctxOf(env, OWNER), { text: 'thiếu nhiều' }, asking({ project_id: 'pad-order', missing: many }));
    expect(tooMany.capability).toMatchObject({ state: 'invalid' });
    expect(tooMany.reply).toContain('tối đa 10');
    expect(await grants(env)).toHaveLength(0);
    const long = await chatTurn(ctxOf(env, OWNER), { text: 'dài' }, asking({ project_id: 'pad-order', missing: ['x'.repeat(500)] }));
    expect(long.capability?.missing[0]).toHaveLength(CAPABILITY_LIMITS.itemChars);
  });

  it('enforces the daily cap per owner', async () => {
    const env = testEnv();
    expect(CHAT_LIMITS.capabilitiesPerDay).toBe(CAPABILITY_LIMITS.perDay);
    const items = ['nhật ký máy in bếp', 'báo cáo tồn kho tháng', 'danh sách bàn trống', 'lịch ca nhân viên phục vụ', 'thống kê món bán chạy',
      'trạng thái máy POS chi nhánh', 'phản hồi khách sau bữa', 'tỉ giá ngoại tệ quầy', 'đơn giao hàng đang chạy', 'cảnh báo nhiệt độ tủ lạnh'];
    expect(items).toHaveLength(CAPABILITY_LIMITS.perDay);
    for (const [i, item] of items.entries()) {
      const out = await chatTurn(ctxOf(env, OWNER), { text: `việc ${i}` }, asking({ project_id: 'pad-order', missing: [`xem ${item}`] }));
      expect(out.capability?.state).toBe('filed');
    }
    const over = await chatTurn(ctxOf(env, OWNER), { text: 'thêm nữa' }, asking({ project_id: 'site-backup', missing: ['bảng xem sao lưu'] }));
    expect(over.capability).toMatchObject({ state: 'limit' });
    expect(await grants(env)).toHaveLength(CAPABILITY_LIMITS.perDay);
    // A risky one waiting for the click is held at the confirm too.
    const risky = await chatTurn(ctxOf(env, OWNER), { text: 'ghi' }, asking(RISKY));
    expect(risky.capability).toMatchObject({ state: 'limit' });
  });
});

const VERDICT: TriageVerdict = {
  summary: 'Cấp công cụ cho trợ lý AI.', completeness: 'ready', questions: [],
  suggested_type: 'feature', suggested_priority: 'high', suggested_severity: 'none', tier: 'quick', estimate_hours: 0.5, related: [],
  risks: '', recommendation: 'approve', reason: 'Rõ ràng.', duplicate_of: null, covers_more: false, compliance: 'ok', compliance_note: '',
  quick_answers: [], proposed_title: '', proposed_description: '', proposed_criteria: [], handling: 'code',
};
const approving: Triager = async () => ({ verdict: VERDICT, model: 'fake', inputTokens: 10, outputTokens: 10, costUsd: 0.001 });

describe('chat capability requests: explicit owner hold', () => {
  const grant = (title: string, ownerHold: boolean) => ({
    project_id: 'pad-order', title, description: 'Trợ lý AI thiếu một công cụ.', business_reason: 'Chặn việc khác.',
    acceptance_criteria: 'Dùng được.', owner_provides: 'cấp công cụ', grant: true, approveNow: false, unblocker: true, ownerHold,
  });

  it('a held grant is never approved by the AI pre-review, while the same unheld grant is; the owner then approves it', async () => {
    const env = testEnv();
    const held = (await fileProposal(env, grant('Cấp cho trợ lý AI: bảng xem tồn kho bếp', true))).id!;
    const free = (await fileProposal(env, grant('Cấp cho trợ lý AI: nhật ký máy in quầy', false))).id!;
    await runTriage(env, Date.now(), approving, async () => undefined);
    const status = async (id: number) => (await rows(env, 'SELECT status, owner_hold FROM requests WHERE id = ?', id))[0];
    expect(await status(free)).toMatchObject({ status: 'approved', owner_hold: 0 });
    expect(await status(held)).toMatchObject({ status: 'submitted', owner_hold: 1 });
    await runTriage(env, Date.now() + 3600_000, approving, async () => undefined);
    expect(await status(held)).toMatchObject({ status: 'submitted' });
    await act(ctxOf(env, OWNER), held, 'approve', { note: 'Chủ dự án duyệt.' });
    expect(await status(held)).toMatchObject({ status: 'approved' });
  });
});

describe('chat capability requests: confirm edge cases', () => {
  it('a forged body against a stored risky pending files only what was stored', async () => {
    const env = testEnv();
    const turn = await chatTurn(ctxOf(env, OWNER), { text: 'quyền ghi đơn' }, asking(RISKY));
    await chatConfirm(ctxOf(env, OWNER), {
      session_id: turn.session_id, action: 'request_capability', project_id: 'site-backup', missing: ['root toàn quyền'], why: 'x',
      blocked_request_id: 1, widens_access: false, risky: false,
    });
    const all = await grants(env);
    expect(all).toHaveLength(1);
    expect(all[0]).toMatchObject({ project_id: 'pad-order', title: `Cấp cho trợ lý AI: ${RISKY.missing[0]}`, owner_hold: 1, status: 'approved' });
    expect(String(all[0]!.description)).not.toContain('root toàn quyền');
  });

  it('says the real status when the owner approval meets a changed status (409)', async () => {
    const env = testEnv();
    const stored: CapabilityPending = {
      action: 'request_capability', project_id: 'pad-order', missing: ['quyền ghi bảng giá'], why: '', blocked_request_id: null,
      risky: true, risk_reason: 'có "ghi"',
    };
    const session = (await chatTurn(ctxOf(env, OWNER), { text: 'quyền ghi' }, asking(RISKY))).session_id;
    // Somebody rejects it first; then the owner's approval meets the changed status.
    const done = await confirmCapability(ctxOf(env, OWNER), session, stored, async (ctx, id, note) => {
      await act(ctx, id, 'reject', { note: 'Không cấp quyền ghi lúc này.' });
      return act(ctx, id, 'approve', { note });
    });
    expect(done.request.status).toBe('rejected');
    expect(done.capability).toMatchObject({ state: 'filed', status: 'rejected' });
  });

  it('the reply after a 409 names the status, never "bạn vừa duyệt"', async () => {
    const env = testEnv();
    const turn = await chatTurn(ctxOf(env, OWNER), { text: 'quyền ghi' }, asking(RISKY));
    const stored = JSON.parse(String((await rows(env, 'SELECT pending FROM chat_sessions WHERE id = ?', turn.session_id))[0]!.pending)) as CapabilityPending;
    const done = await confirmCapability(ctxOf(env, OWNER), turn.session_id, stored, async (ctx, id) => {
      await act(ctx, id, 'reject', { note: 'Không cấp quyền ghi lúc này.' });
      return act(ctx, id, 'approve', { note: 'x' });
    });
    expect(done.reply).toContain('chưa duyệt được');
    expect(done.reply).toContain(STATUS_LABELS.rejected);
    expect(done.reply).not.toContain('bạn vừa duyệt');
  });
});
