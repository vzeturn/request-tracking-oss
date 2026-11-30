import { describe, expect, it } from 'vitest';
import type { Env } from '../src/env';
import { currentCheck } from '../src/services/acceptGate';
import { runAcceptCheck } from '../src/services/acceptCheck';
import { loadAcceptReview, overrideAcceptRow } from '../src/services/acceptReview';
import { runAutoAccept } from '../src/services/autoAccept';
import { answeredLines, unanswered } from '../src/services/reopenAnswers';
import { createRequest, getRequest } from '../src/services/requests';
import { setSetting } from '../src/services/settings';
import { isSiteOnly, siteOnlyCriteria } from '../src/services/siteCheck';
import { act } from '../src/services/workflow';
import { AGENT, COVERS, FEATURE, OWNER, PARTNER, ctxOf, testEnv } from './d1';
import { delivered as partnerDelivered, fakeClient, loopEnv, redeliver, reply } from './acceptKit';

/** RT-1418 (accept follows the current AI check), RT-1419 (site-only work through partner_check), RT-1420 (answer after a reopen). */

type Raw = { prepare: (sql: string) => { run: (...a: unknown[]) => unknown; all: (...a: unknown[]) => unknown[] } };
const raw = (env: Env): Raw => (env.DB as unknown as { raw: Raw }).raw;
const on = (env: Env, key: string, mode = 'refuse') => setSetting(env, key, mode, new Date().toISOString());
const kinds = async (env: Env, id: number) => (await getRequest(ctxOf(env, OWNER), id)).events.map((e) => e.kind);
const status = async (env: Env, id: number) => (await getRequest(ctxOf(env, OWNER), id)).status;

const WORK = { solution: 'Thêm phiếu món sau phiếu tổng.', result: 'In ra 1 phiếu tổng và 3 phiếu món.', no_tests_reason: 'Kiểm tra bằng tay trên máy thật.' };
const VERIFY = 'Nơi kiểm tra: https://demo-pos.test/orders' + COVERS;

interface Line { criterion: string; status: string; needed?: string }
const MET = (criterion: string): Line => ({ criterion, status: 'met' });
const NOT_MET = (criterion: string, needed = 'Ảnh phiếu in thử.'): Line => ({ criterion, status: 'not_met', needed });

/** Stores a finished AI check for the request's current delivery; null lines = a check that reached no verdict. */
function storeCheck(env: Env, id: number, state: string, lines: Line[] | null): number {
  const verdict = lines === null ? null : JSON.stringify({
    criteria: lines.map((l) => ({ criterion: l.criterion, status: l.status, evidence: 'x', needed: l.needed ?? '', provider: 'team', clear: true })),
    summary: 's',
  });
  raw(env).prepare(`INSERT INTO accept_checks (request_id, delivered_at, state, verdict_json, created_at)
    SELECT id, delivered_at, ?, ?, '2026-11-27T00:00:00Z' FROM requests WHERE id = ?`).run(state, verdict, id);
  return (raw(env).prepare('SELECT MAX(id) AS id FROM accept_checks WHERE request_id = ?').all(id)[0] as { id: number }).id;
}

/** An owner-direct request started by the agent, with the given criteria. */
async function started(env: Env, criteria = FEATURE.acceptance_criteria): Promise<number> {
  const made = await createRequest(ctxOf(env, AGENT), { ...FEATURE, acceptance_criteria: criteria }, { ownerDirect: true });
  await act(ctxOf(env, AGENT), made.id, 'start');
  return made.id;
}

async function waiting(env: Env): Promise<number> {
  const id = await started(env);
  await act(ctxOf(env, AGENT), id, 'deliver', WORK);
  return id;
}

describe('RT-1418: accept follows the AI check of the current delivery', () => {
  it('refuses a single accept until every open line has a waiver reason, then stores and logs each waiver', async () => {
    const env = testEnv();
    await on(env, 'accept_ai_gate');
    const id = await partnerDelivered(env);
    const checkId = storeCheck(env, id, 'fail', [MET('A'), NOT_MET('Có công tắc'), { criterion: 'Ảnh in thử', status: 'needs_evidence' }]);
    const partner = ctxOf(env, PARTNER);
    await expect(act(partner, id, 'accept', { note: 'Ổn rồi' })).rejects.toMatchObject({
      code: 'INVALID', message: expect.stringContaining('dòng 2 (Có công tắc); dòng 3 (Ảnh in thử)'), fields: { waivers: expect.any(String) },
    });
    const short = [{ line: 2, reason: 'ngắn' }, { line: 3, reason: 'Ảnh đã gửi qua Zalo, đúng mẫu' }];
    await expect(act(partner, id, 'accept', { waivers: short })).rejects.toMatchObject({ message: expect.not.stringContaining('dòng 3') });
    expect(await status(env, id)).toBe('delivered');

    const full = [{ line: 2, reason: 'Công tắc đã có ở trang máy in, tôi đã bấm thử' }, short[1]];
    await act(partner, id, 'accept', { waivers: full });
    expect(await status(env, id)).toBe('accepted');
    expect((await kinds(env, id)).filter((k) => k === 'accept_waiver')).toHaveLength(2);
    expect(raw(env).prepare('SELECT check_id, idx, decision FROM accept_overrides WHERE request_id = ? ORDER BY idx').all(id))
      .toEqual([{ check_id: checkId, idx: 1, decision: 'dismissed' }, { check_id: checkId, idx: 2, decision: 'dismissed' }]);
  });

  it('counts a correction made on the evidence card as the waiver', async () => {
    const env = testEnv();
    await on(env, 'accept_ai_gate');
    const id = await partnerDelivered(env);
    const checkId = storeCheck(env, id, 'fail', [NOT_MET('Có công tắc')]);
    await overrideAcceptRow(ctxOf(env, OWNER), id, { check_id: checkId, index: 0, decision: 'dismissed', note: 'Đã bấm thử công tắc' });
    await act(ctxOf(env, OWNER), id, 'accept', {});
    expect(await status(env, id)).toBe('accepted');
  });

  it('needs one reason when the check reached no verdict, and only flags in flag mode', async () => {
    const env = testEnv();
    await on(env, 'accept_ai_gate');
    const id = await partnerDelivered(env);
    storeCheck(env, id, 'failed', null);
    expect((await currentCheck(env, id)).state).toBe('failed');
    await expect(act(ctxOf(env, PARTNER), id, 'accept', {})).rejects.toMatchObject({ code: 'INVALID', fields: { note: expect.any(String) } });
    await act(ctxOf(env, PARTNER), id, 'accept', { note: 'Tôi đã thử in 3 món tại quầy, đủ phiếu' });
    expect(await kinds(env, id)).toContain('accept_waiver');

    const flagged = testEnv();
    await on(flagged, 'accept_ai_gate', 'flag');
    const other = await partnerDelivered(flagged);
    storeCheck(flagged, other, 'fail', [NOT_MET('Có công tắc')]);
    await act(ctxOf(flagged, PARTNER), other, 'accept', {});
    expect(await status(flagged, other)).toBe('accepted');
    expect(await kinds(flagged, other)).toContain('accept_ai_gate_flag');
  });

  it('after a reopen the old verdict is history, and the check runs again on the new delivery', async () => {
    const env = loopEnv();
    await on(env, 'accept_ai_gate');
    const id = await partnerDelivered(env);
    const old = storeCheck(env, id, 'fail', [NOT_MET('Có công tắc')]);
    await act(ctxOf(env, PARTNER), id, 'reopen', { note: 'Chưa có công tắc theo máy in.' });
    await redeliver(env, id, 'Thêm công tắc bật tắt cho từng máy in.');
    const stale = await loadAcceptReview(ctxOf(env, OWNER), id);
    expect(stale).toMatchObject({ check_id: old, current: false, can_override: false });
    await expect(overrideAcceptRow(ctxOf(env, OWNER), id, { check_id: old, index: 0, decision: 'met', note: 'Đã thấy công tắc' }))
      .rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(await currentCheck(env, id)).toMatchObject({ id: null, state: 'none' });

    const { client, calls } = fakeClient([reply([{ status: 'met' }, { status: 'met' }])]);
    await runAcceptCheck(env, Date.now(), client);
    expect(calls).toHaveLength(1);
    expect(await loadAcceptReview(ctxOf(env, OWNER), id)).toMatchObject({ current: true, effective: 'pass' });
    await act(ctxOf(env, PARTNER), id, 'accept', {});
    expect(await status(env, id)).toBe('accepted');
  });

  it('a delivery that would close on its own waits for the AI check while the last one has open lines', async () => {
    const env = testEnv();
    await on(env, 'accept_ai_gate');
    const id = await waiting(env);
    storeCheck(env, id, 'fail', [NOT_MET('Có công tắc')]);
    await act(ctxOf(env, OWNER), id, 'reopen', { note: 'Chưa có công tắc theo máy in.' });
    await act(ctxOf(env, AGENT), id, 'deliver', { ...WORK, verification: VERIFY });
    expect(await status(env, id)).toBe('delivered');
    expect(await kinds(env, id)).toContain('deliver_close_held');
  });

  it('auto-accept leaves a delivery with open AI lines or a waiting partner_check to a person', async () => {
    const env = testEnv();
    await Promise.all([on(env, 'accept_ai_gate'), on(env, 'partner_check_gate')]);
    const failing = await waiting(env);
    storeCheck(env, failing, 'fail', [NOT_MET('Có công tắc')]);
    const site = await started(env);
    await act(ctxOf(env, AGENT), site, 'deliver', { ...WORK, verification: VERIFY, partner_check: 'Chị An in thử một order tại quầy bếp' });
    const plain = await waiting(env);
    expect(await runAutoAccept(env, Date.now() + 200 * 3_600_000)).toMatchObject({ blocked: 2, noticed: 1, accepted: 0 });
    expect(await kinds(env, failing)).not.toContain('auto_accept_notice');
    expect(await kinds(env, plain)).toContain('auto_accept_notice');
  });
});

describe('RT-1419: site or device-only work goes through partner_check', () => {
  const SITE = 'In đúng phiếu tại cửa hàng trên máy in thật.\nCó công tắc bật tắt theo máy in.';
  const SITE_VERIFY = 'Nơi kiểm tra: https://demo-pos.test/orders\n1. In đúng phiếu tại cửa hàng trên máy in thật: in thử máy ảo đạt.\n2. Có công tắc bật tắt theo máy in: đạt.';

  it('reads site-only wording, accents or not, and leaves ordinary criteria alone', () => {
    for (const c of ['Kiểm tra tại khách sạn Blue Bay', 'Thử trên máy in thật', 'Chạy on-site', 'kiem tra tai cho', 'Works on a real device']) expect(isSiteOnly(c)).toBe(true);
    for (const c of ['Có công tắc bật tắt theo máy in', 'PDA hiển thị đúng món', 'Trang cửa hàng hiển thị logo']) expect(isSiteOnly(c)).toBe(false);
    expect(siteOnlyCriteria(SITE, ['Khách xác nhận màu in'])).toEqual(['In đúng phiếu tại cửa hàng trên máy in thật.', 'Khách xác nhận màu in']);
  });

  it('refuses a deliver of a site-only criterion without partner_check, and waits for the partner with one', async () => {
    const env = testEnv();
    await on(env, 'partner_check_gate');
    const id = await started(env, SITE);
    await expect(act(ctxOf(env, AGENT), id, 'deliver', { ...WORK, verification: SITE_VERIFY })).rejects.toMatchObject({
      code: 'INVALID', message: expect.stringContaining('tại cửa hàng trên máy in thật'), fields: { partner_check: expect.any(String) },
    });
    expect(await status(env, id)).toBe('in_progress');
    await act(ctxOf(env, AGENT), id, 'deliver', { ...WORK, verification: SITE_VERIFY, partner_check: 'Chị An in thử một order tại quầy bếp cửa hàng' });
    expect(await status(env, id)).toBe('delivered');
  });

  it('a line the last AI check marked external needs partner_check on the next delivery', async () => {
    const env = testEnv();
    await on(env, 'partner_check_gate');
    const id = await waiting(env);
    storeCheck(env, id, 'missing_evidence', [MET('A'), { criterion: 'Khách xác nhận màu in', status: 'external' }]);
    await act(ctxOf(env, OWNER), id, 'reopen', { note: 'Cần khách xác nhận màu.' });
    await expect(act(ctxOf(env, AGENT), id, 'deliver', { ...WORK, verification: VERIFY })).rejects.toMatchObject({
      code: 'INVALID', message: expect.stringContaining('Khách xác nhận màu in'),
    });
  });

  it('a request with an unconfirmed partner_check is accepted only with who checked what', async () => {
    const env = testEnv();
    await on(env, 'partner_check_gate');
    const id = await started(env);
    await act(ctxOf(env, AGENT), id, 'deliver', { ...WORK, verification: VERIFY, partner_check: 'Chị An in thử một order tại quầy bếp' });
    const owner = ctxOf(env, OWNER);
    await expect(act(owner, id, 'accept', {})).rejects.toMatchObject({ code: 'INVALID', fields: { note: expect.stringContaining('quầy bếp') } });
    await expect(act(owner, id, 'accept', { note: 'ok' })).rejects.toMatchObject({ code: 'INVALID' });
    await act(owner, id, 'accept', { partner_confirmation: 'Chị An đã in thử tại quầy bếp, đủ 4 phiếu' });
    expect(await status(env, id)).toBe('accepted');
    expect(await kinds(env, id)).toContain('partner_check_confirmed');
  });

  it('the AI acceptor does not accept in place of a pending partner_check', async () => {
    const env = loopEnv();
    await on(env, 'partner_check_gate');
    const id = await started(env);
    await act(ctxOf(env, AGENT), id, 'deliver', { ...WORK, verification: VERIFY, partner_check: 'Chị An in thử một order tại quầy bếp' });
    const { client } = fakeClient([reply([{ status: 'met' }, { status: 'met' }])]);
    expect(await runAcceptCheck(env, Date.now(), client)).toMatchObject({ request: id, action: 'partner_check_hold' });
    expect(await status(env, id)).toBe('delivered');
  });
});

describe('RT-1420: a delivery after a reopen answers each open line of the last AI check', () => {
  const ANSWER = '\nAI 2: đã thêm công tắc theo máy in, ảnh ở https://demo-pos.test/printers';

  it('reads numbered answers and lists the lines left', () => {
    expect([...answeredLines('AI 2: đã sửa xong và có ảnh', '- AI#3 — thêm công tắc ở trang máy in\nAI 4: ngắn')]).toEqual([2, 3]);
    const failing = [{ line: 2, criterion: 'B', needed: '' }, { line: 4, criterion: 'D', needed: '' }];
    expect(unanswered(failing, 'AI 2: đã sửa xong và có ảnh')).toEqual([failing[1]]);
  });

  it('refuses a deliver that skips an open line, and takes one that answers it', async () => {
    const env = testEnv();
    await on(env, 'reopen_answer_gate');
    const id = await waiting(env);
    storeCheck(env, id, 'fail', [MET('Order 3 món'), NOT_MET('Có công tắc bật tắt theo máy in', 'Ảnh công tắc')]);
    await act(ctxOf(env, OWNER), id, 'reopen', { note: 'Chưa có công tắc theo máy in.' });
    await expect(act(ctxOf(env, AGENT), id, 'deliver', { ...WORK, verification: VERIFY })).rejects.toMatchObject({
      code: 'INVALID', message: expect.stringContaining('AI 2 (Có công tắc bật tắt theo máy in; cần: Ảnh công tắc)'),
      fields: { verification: expect.any(String) },
    });
    await act(ctxOf(env, AGENT), id, 'deliver', { ...WORK, verification: VERIFY + ANSWER });
    expect(await status(env, id)).toBe('accepted');
    expect(await kinds(env, id)).toContain('deliver_reopen_answers');
  });

  it('a line corrected before the reopen needs no answer', async () => {
    const env = testEnv();
    await on(env, 'reopen_answer_gate');
    const id = await waiting(env);
    const checkId = storeCheck(env, id, 'fail', [NOT_MET('Có công tắc bật tắt theo máy in')]);
    await overrideAcceptRow(ctxOf(env, OWNER), id, { check_id: checkId, index: 0, decision: 'dismissed', note: 'Đã bấm thử công tắc' });
    await act(ctxOf(env, OWNER), id, 'reopen', { note: 'Thiếu phần in lại phiếu.' });
    await act(ctxOf(env, AGENT), id, 'deliver', { ...WORK, verification: VERIFY });
    expect(await status(env, id)).toBe('accepted');
  });
});
