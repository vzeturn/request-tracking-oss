import { afterEach, describe, expect, it } from 'vitest';
import { createRequest, getRequest } from '../src/services/requests';
import { act, answerOption } from '../src/services/workflow';
import { candidates } from '../src/services/cloudDispatch';
import { requestImacAccess } from '../src/services/imacAccess';
import { requestCapabilities } from '../src/services/capabilityNeeds';
import { answerDecision, waitOrDecide } from '../src/services/decisionAnswer';
import { closeStaleDecisions, loadDecision, openDecisionOf, useDecisionCards, type DecisionRow } from '../src/services/decisions';
import { setDispatchTuning } from '../src/services/dispatchTuning';
import { handleDecisionPress } from '../src/discord/decisionInteraction';
import type { Env } from '../src/env';
import { AGENT, FEATURE, OWNER, PARTNER, ctxOf, testEnv } from './d1';

async function setup() {
  const env = testEnv({ FILE_LINK_SECRET: 'test-secret' } as never);
  await env.DB.prepare("UPDATE projects SET github = 'example-org/acme-pad-order' WHERE id = 'pad-order'").run();
  const made = await createRequest(ctxOf(env, PARTNER), { ...FEATURE, title: 'Việc cần quyền' });
  await act(ctxOf(env, OWNER), made.id, 'approve');
  await env.DB.prepare("UPDATE requests SET status = 'in_progress' WHERE id = ?").bind(made.id).run();
  return { env, id: made.id };
}

const asks = async (env: Env, id: number) =>
  (await env.DB.prepare('SELECT id, source, tier, status, answer, answered_by FROM decision_asks WHERE request_id = ? ORDER BY id').bind(id)
    .all<{ id: number; source: string; tier: string; status: string; answer: string; answered_by: string }>()).results;

const comments = async (env: Env, id: number) =>
  (await env.DB.prepare("SELECT body FROM comments WHERE request_id = ? ORDER BY id").bind(id).all<{ body: string }>()).results.map((c) => c.body);

/** An ask outside the hub's autonomy: it needs a paid plan. */
const PAID = { missing: ['quyền admin GitHub org'], why: 'cần nâng gói trả phí GitHub Team để bật branch protection' };

async function deliverGrant(env: Env, grantId: number) {
  await act(ctxOf(env, AGENT), grantId, 'start', {} as never);
  await act(ctxOf(env, AGENT), grantId, 'deliver', {
    solution: 'Đã cấp quyền.', result: 'Phiên cloud làm tiếp được.', verification: '1. Nơi kiểm tra: gh api orgs/example-org, role = admin.\n2. Nơi kiểm tra: get_request RT-0001, đã chạy lại.',
  } as never);
}

describe('permission asks go through one decision card (RT-0864)', () => {
  afterEach(() => useDecisionCards(null));

  it('posts each ask once through the card port and collapses the card an ask replaces', async () => {
    const { env, id } = await setup();
    const posted: number[] = [];
    const refreshed: DecisionRow[] = [];
    useDecisionCards({ post: async (_, askId) => { posted.push(askId); }, refresh: async (_, row) => { refreshed.push(row); } });
    await requestImacAccess(ctxOf(env, AGENT), id, PAID);
    const first = (await openDecisionOf(env, id))!.id;
    await requestImacAccess(ctxOf(env, AGENT), id, { ...PAID, missing: ['quyền admin Fly org'] });
    const second = (await openDecisionOf(env, id))!.id;
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(posted).toEqual([first, second]);
    expect(refreshed).toEqual([expect.objectContaining({ id: first, status: 'closed' })]);
  });

  it('lets the hub answer an ask within its autonomy at once: card posted answered, grant filed, request parked on it', async () => {
    const { env, id } = await setup();
    const result = await requestImacAccess(ctxOf(env, AGENT), id, { missing: ['quyền ghi repo LGC-PadOrder'], why: 'git push trả 403' });
    expect(result).toMatchObject({ created: true, parked: true });
    expect(await asks(env, id)).toEqual([
      expect.objectContaining({ source: 'imac_access', tier: 'hub', status: 'answered', answer: 'Cấp cho cả tổ chức', answered_by: 'AI hub' }),
    ]);
    const event = await env.DB.prepare("SELECT detail FROM events WHERE request_id = ? AND kind = 'decision'").bind(id).first<{ detail: string }>();
    expect(event?.detail).toContain('AI hub tự chọn: Cấp cho cả tổ chức vì trong quyền tự quyết của AI hub');
    expect(await getRequest(ctxOf(env, OWNER), id)).toMatchObject({ waiting_on: 'hub' });
  });

  it('honours the session\'s own recommended option: "this project only" files a project-scoped grant', async () => {
    const { env, id } = await setup();
    const result = await requestImacAccess(ctxOf(env, AGENT), id, {
      missing: ['quyền đọc Sentry'], why: 'xem lỗi',
      options: [
        { label: 'Chỉ dự án này', risk: 'low', recommended: true, value: 'grant_project' },
        { label: 'Không cấp', risk: 'medium', value: 'refuse' },
      ],
    });
    const grant = await getRequest(ctxOf(env, OWNER), Number(result.grant.slice(3)));
    expect(grant.title).toBe('Cấp cho trợ lý AI (dự án pad-order): quyền đọc Sentry');
  });

  it('waits on the owner for an out-of-autonomy ask; only the owner answers; the grant is filed and the request resumes on its delivery', async () => {
    const { env, id } = await setup();
    const result = await requestImacAccess(ctxOf(env, AGENT), id, PAID);
    expect(result).toMatchObject({ grant: '', created: false, parked: true });
    const waiting = await getRequest(ctxOf(env, OWNER), id);
    expect(waiting).toMatchObject({ waiting_on: 'owner' });
    expect(waiting.waiting_options).toEqual(['Chỉ dự án pad-order', 'Cấp cho cả tổ chức', 'Không cấp']);
    const open = await openDecisionOf(env, id);
    expect(open).toMatchObject({ tier: 'owner', status: 'open', source: 'imac_access' });
    expect(open?.ask.options[0]).toMatchObject({ risk: 'medium', recommended: true, value: 'grant_project' });

    await expect(answerDecision(ctxOf(env, AGENT), open!.id, { indexes: [0] })).rejects.toThrow(/chủ dự án/);
    await expect(answerDecision(ctxOf(env, PARTNER), open!.id, { indexes: [0] })).rejects.toThrow();

    const answered = await answerDecision(ctxOf(env, OWNER), open!.id, { indexes: [0] });
    expect(answered.grant).toMatch(/^RT-/);
    expect(answered.ask).toMatchObject({ status: 'answered', answer: 'Chỉ dự án pad-order', answered_by: OWNER.name });
    expect(await comments(env, id)).toContain('Chọn: Chỉ dự án pad-order');
    const grantId = Number(answered.grant.slice(3));
    expect(await getRequest(ctxOf(env, OWNER), id)).toMatchObject({ waiting_on: 'hub', waiting_blocked_by: { id: grantId } });
    expect((await candidates(env, Date.now())).map((c) => c.id)).not.toContain(id);

    await deliverGrant(env, grantId);
    expect(await getRequest(ctxOf(env, OWNER), id)).toMatchObject({ waiting_on: 'scheduled' });
    expect((await candidates(env, Date.now() + 1000)).map((c) => c.id)).toContain(id);
    await expect(answerDecision(ctxOf(env, OWNER), open!.id, { indexes: [1] })).rejects.toThrow(/đã được trả lời/);
  });

  it('puts the request back in the queue at once when the owner refuses or types an answer', async () => {
    const { env, id } = await setup();
    await requestImacAccess(ctxOf(env, AGENT), id, PAID);
    const refused = await answerDecision(ctxOf(env, OWNER), (await openDecisionOf(env, id))!.id, { indexes: [2] });
    expect(refused.grant).toBe('');
    expect(await getRequest(ctxOf(env, OWNER), id)).toMatchObject({ waiting_on: 'scheduled' });
    expect((await candidates(env, Date.now() + 1000)).map((c) => c.id)).toContain(id);

    await requestImacAccess(ctxOf(env, AGENT), id, PAID);
    const typed = await answerDecision(ctxOf(env, OWNER), (await openDecisionOf(env, id))!.id, { text: 'Dùng tài khoản bot sẵn có' });
    expect(typed.answer).toBe('Dùng tài khoản bot sẵn có');
    expect(await comments(env, id)).toContain('Trả lời: Dùng tài khoản bot sẵn có');
    expect(await getRequest(ctxOf(env, OWNER), id)).toMatchObject({ waiting_on: 'scheduled' });
  });

  it('answers on Discord by editing the same card: button, "Khác…" modal, and a card answered elsewhere collapses', async () => {
    const { env, id } = await setup();
    await requestImacAccess(ctxOf(env, AGENT), id, PAID);
    const askId = (await openDecisionOf(env, id))!.id;
    const other = await handleDecisionPress(ctxOf(env, OWNER), {}, { kind: 'other', askId });
    expect(await other.json()).toMatchObject({ type: 9, data: { custom_id: `dqm:${askId}` } });
    await expect(handleDecisionPress(ctxOf(env, AGENT), {}, { kind: 'option', askId, index: 0 })).rejects.toThrow(/chủ dự án/);

    const modal = await handleDecisionPress(ctxOf(env, OWNER), { data: { components: [{ components: [{ custom_id: 'answer', value: 'Để mai' }] }] } }, { kind: 'modal', askId });
    const body = await modal.json() as { type: number; data: { components: unknown[]; embeds: Array<{ title: string }> } };
    expect(body.type).toBe(7);
    expect(body.data.components).toEqual([]);
    expect(body.data.embeds[0]?.title).toBe('✓ Đã chọn · Cấp quyền');

    // Asked again, answered on the web first: a later tap on the card only collapses it.
    await requestImacAccess(ctxOf(env, AGENT), id, PAID);
    const second = (await openDecisionOf(env, id))!.id;
    await answerOption(ctxOf(env, OWNER), id, 2);
    const late = await (await handleDecisionPress(ctxOf(env, OWNER), {}, { kind: 'option', askId: second, index: 0 })).json() as { type: number; data: { components: unknown[]; embeds: Array<{ title: string }> } };
    expect(late).toMatchObject({ type: 7, data: { components: [] } });
    expect(late.data.embeds[0]?.title).toBe('✓ Đã xử lý · Cấp quyền');
    expect((await loadDecision(env, second)).status).toBe('closed');
  });

  it('supports multi-select through set_waiting rich options', async () => {
    const { env, id } = await setup();
    const done = await waitOrDecide(ctxOf(env, AGENT), id, {
      waiting_on: 'owner', note: 'Cần quyền nào cho tài khoản Fly? Việc này cần nâng gói trả phí.', header: 'Quyền Fly', multi_select: true,
      options: [
        { label: 'Quyền deploy', description: 'fly deploy', risk: 'medium', recommended: true },
        { label: 'Quyền đọc log', description: 'fly logs', risk: 'low' },
        { label: 'Quyền quản trị org', description: 'mời thành viên', risk: 'high' },
      ],
      analysis: { need: 'quyền Fly', why: 'deploy bản sửa', impact_if_no: 'Bản sửa nằm chờ.' },
    });
    expect(done).toMatchObject({ decided_by: 'owner' });
    const open = await openDecisionOf(env, id);
    expect(open?.ask).toMatchObject({ multiSelect: true, header: 'Quyền Fly' });
    await answerDecision(ctxOf(env, OWNER), open!.id, { indexes: [0, 1] });
    expect(await comments(env, id)).toContain('Chọn: Quyền deploy; Quyền đọc log');
    expect(await getRequest(ctxOf(env, OWNER), id)).toMatchObject({ waiting_on: 'scheduled' });
  });

  it('lets the hub answer an AI\'s plain question within its authority, and a plain access question (RT-0937)', async () => {
    const { env, id } = await setup();
    const plain = await waitOrDecide(ctxOf(env, AGENT), id, { waiting_on: 'owner', note: 'Deploy bản này lên production bây giờ?', options: ['Deploy ngay', 'Để tối'] });
    expect(plain).toMatchObject({ decided_by: 'hub', request: { waiting_on: '' } });
    expect(plain.decision).toContain('AI hub tự chọn: Deploy ngay');
    expect(await asks(env, id)).toEqual([expect.objectContaining({ source: 'set_waiting', tier: 'hub', answer: 'Deploy ngay' })]);

    const access = await waitOrDecide(ctxOf(env, AGENT), id, { waiting_on: 'owner', note: 'Cần quyền đọc dự án Sentry pad-order để xem lỗi', options: ['Cấp quyền đọc', 'Bỏ qua phần Sentry'] });
    expect(access.decided_by).toBe('hub');
    expect(access.decision).toContain('AI hub tự chọn: Cấp quyền đọc');
    expect((await asks(env, id)).at(-1)).toMatchObject({ source: 'set_waiting', tier: 'hub', answered_by: 'AI hub' });
  });

  it('keeps money, physical steps and acceptance with the owner, refuses a missing key, and stops after the budget (RT-0937)', async () => {
    const { env, id } = await setup();
    const paid = await waitOrDecide(ctxOf(env, AGENT), id, { waiting_on: 'owner', note: 'Cần nâng gói trả phí Fly để thêm máy', options: ['Nâng gói', 'Giữ gói'] });
    expect(paid).toMatchObject({ decided_by: 'owner', request: { waiting_on: 'owner' } });
    await waitOrDecide(ctxOf(env, AGENT), id, { waiting_on: '' });
    const site = await waitOrDecide(ctxOf(env, AGENT), id, { waiting_on: 'owner', note: 'Cần người tại quán bật máy POS rồi chạy lệnh cài', options: ['Đã nhờ quán', 'Hẹn mai'] });
    expect(site.decided_by).toBe('owner');
    await waitOrDecide(ctxOf(env, AGENT), id, { waiting_on: '' });
    await expect(waitOrDecide(ctxOf(env, AGENT), id, { waiting_on: 'owner', note: 'Thiếu khoá API Sentry để đọc lỗi production', options: ['Gửi khoá', 'Bỏ qua'] }))
      .rejects.toThrow(/request_capability|Thiếu khoá/);
    // RT-1048: different questions are always answered (no per-request cap); only the same question repeated stops.
    for (const n of ['chia phần việc', 'đặt tên nhánh', 'thứ tự test', 'cách đặt log']) {
      expect((await waitOrDecide(ctxOf(env, AGENT), id, { waiting_on: 'owner', note: `Chọn ${n} cho phần này`, options: ['Phương án một', 'Phương án hai'] })).decided_by).toBe('hub');
    }
    for (const _ of [1, 2]) {
      expect((await waitOrDecide(ctxOf(env, AGENT), id, { waiting_on: 'owner', note: 'Chọn cách chia phần việc lặp lại', options: ['Chia hai PR', 'Một PR'] })).decided_by).toBe('hub');
    }
    const loop = await waitOrDecide(ctxOf(env, AGENT), id, { waiting_on: 'owner', note: 'Chọn cách chia phần việc lặp lại', options: ['Chia hai PR', 'Một PR'] });
    expect(loop).toMatchObject({ decided_by: '', request: { waiting_on: 'owner' } });
  });

  it('decides an option-less AI owner wait itself, but keeps the three kinds plus passwords with the owner (RT-1048)', async () => {
    const { env, id } = await setup();
    const free = await waitOrDecide(ctxOf(env, AGENT), id, { waiting_on: 'owner', note: 'Không rõ nên tách module này thành hai file hay giữ một file' });
    expect(free).toMatchObject({ decided_by: 'hub', request: { waiting_on: 'scheduled' } });
    expect((await env.DB.prepare("SELECT COUNT(*) n FROM events WHERE request_id = ? AND kind = 'owner_wait_auto_answered'").bind(id).first<{ n: number }>())?.n).toBe(1);
    for (const note of ['Cần chi tiền mua thêm gói trả phí cho dịch vụ', 'Gửi thư pháp lý nhân danh owner cho đối tác', 'Xoá dữ liệu khách không có bản sao lưu', 'Cần mật khẩu seapms để đăng nhập', 'Xoá toàn bộ bảng khách cũ trên production']) {
      await waitOrDecide(ctxOf(env, AGENT), id, { waiting_on: '' });
      const bare = await waitOrDecide(ctxOf(env, AGENT), id, { waiting_on: 'owner', note }).catch((e: Error) => e);
      expect(bare instanceof Error || bare.decided_by === '').toBe(true); // never decided by the hub without options
      await waitOrDecide(ctxOf(env, AGENT), id, { waiting_on: '' }).catch(() => undefined);
      const kept = await waitOrDecide(ctxOf(env, AGENT), id, { waiting_on: 'owner', note, options: ['Đồng ý', 'Từ chối'] });
      expect(kept.decided_by).toBe('owner');
      expect(kept.request.waiting_on).toBe('owner');
    }
  });

  it('leaves plain owner questions alone when owner_wait_auto_answer is off', async () => {
    const { env, id } = await setup();
    await setDispatchTuning(ctxOf(env, OWNER), { owner_wait_auto_answer: false });
    const plain = await waitOrDecide(ctxOf(env, AGENT), id, { waiting_on: 'owner', note: 'Deploy bản này lên production bây giờ?', options: ['Deploy ngay', 'Để tối'] });
    expect(plain).toMatchObject({ decided_by: '', request: { waiting_on: 'owner' } });
  });

  it('never asks the owner for a key no source has: the hub waits for the AI to provision it (RT-0781)', async () => {
    const { env, id } = await setup();
    const asked = await requestCapabilities(ctxOf(env, AGENT), id, [{ kind: 'secret', name: 'APPLE_ID_PASSWORD_X', why: 'ký ứng dụng' }], async () => new Response('{}', { status: 404 }));
    expect(asked.waiting_on).toBe('hub');
    expect(await openDecisionOf(env, id)).not.toMatchObject({ tier: 'owner' });
  });
});

describe('stale decision cards (RT-0864)', () => {
  afterEach(() => useDecisionCards(null));

  it('closes an open ask and redraws its card once the request no longer waits on the owner', async () => {
    const { env, id } = await setup();
    const redrawn: DecisionRow[] = [];
    useDecisionCards({ post: async () => {}, refresh: async (_env, row) => { redrawn.push(row); } });
    await requestImacAccess(ctxOf(env, AGENT), id, PAID);
    expect(await closeStaleDecisions(env)).toBe(0);
    await env.DB.prepare("UPDATE requests SET waiting_on = '' WHERE id = ?").bind(id).run();
    expect(await closeStaleDecisions(env)).toBe(1);
    expect(await openDecisionOf(env, id)).toBeNull();
    expect(redrawn.map((row) => row.status)).toEqual(['closed']);
    expect(await closeStaleDecisions(env)).toBe(0);
  });
});
