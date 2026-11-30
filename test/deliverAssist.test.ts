import { describe, expect, it } from 'vitest';
import type { Env } from '../src/env';
import { createRequest, getRequest } from '../src/services/requests';
import { setSetting } from '../src/services/settings';
import { act } from '../src/services/workflow';
import { DELIVER_ASSIST_KEY } from '../src/services/deliverAssist';
import { CHILD_EVENT, SPLIT_EVENT, SPLIT_FAILED_EVENT, planPartnerSplit, splitPartnerCheck, undoSplit } from '../src/services/partnerSplit';
import { PREFILL_EVENT } from '../src/services/evidencePrefill';
import { AGENT, COVERS, FEATURE, OWNER, ctxOf, testEnv } from './d1';

/** RT-1533: the deliver assist, end to end through the deliver action (fake D1). */

type Raw = { prepare: (sql: string) => { all: (...a: unknown[]) => unknown[] } };
const raw = (env: Env): Raw => (env.DB as unknown as { raw: Raw }).raw;
const turnOn = (env: Env, until = '2099-01-01T00:00:00.000Z') => setSetting(env, DELIVER_ASSIST_KEY, until, new Date().toISOString());
const detail = (env: Env, id: number) => getRequest(ctxOf(env, OWNER), id);

const WORK = { solution: 'Thêm phiếu món sau phiếu tổng.', result: 'In ra 1 phiếu tổng và 3 phiếu món.', no_tests_reason: 'Kiểm tra bằng tay trên máy thật.' };
const VERIFY = 'Nơi kiểm tra: https://demo-pos.test/orders' + COVERS;
const ON_SITE = 'Anh An in thử một order 3 món trên máy in bếp tại quán và chụp ảnh phiếu.';

async function started(env: Env, criteria = FEATURE.acceptance_criteria): Promise<number> {
  const made = await createRequest(ctxOf(env, AGENT), { ...FEATURE, acceptance_criteria: criteria }, { ownerDirect: true });
  await act(ctxOf(env, AGENT), made.id, 'start');
  return made.id;
}

const childrenOf = (env: Env, parentId: number) => raw(env).prepare(
  "SELECT request_id AS id FROM events WHERE kind = ? AND detail LIKE ?",
).all(CHILD_EVENT, `%RT-${String(parentId).padStart(4, '0')}%`) as { id: number }[];

describe('RT-1533 partner_check split', () => {
  it('is off by default: the delivery waits for the partner as before', async () => {
    const env = testEnv();
    const id = await started(env);
    await act(ctxOf(env, AGENT), id, 'deliver', { ...WORK, verification: VERIFY, partner_check: ON_SITE });
    const d = await detail(env, id);
    expect(d.status).toBe('delivered');
    expect(d.partner_check).toBe(ON_SITE);
    expect(childrenOf(env, id)).toEqual([]);
  });

  it('stays off once the switch has expired', async () => {
    const env = testEnv();
    await turnOn(env, '2020-01-01T00:00:00.000Z');
    const id = await started(env);
    await act(ctxOf(env, AGENT), id, 'deliver', { ...WORK, verification: VERIFY, partner_check: ON_SITE });
    expect((await detail(env, id)).status).toBe('delivered');
  });

  it('moves the on-site part to a delivered child request and closes the parent at once', async () => {
    const env = testEnv();
    await turnOn(env);
    const id = await started(env);
    await act(ctxOf(env, AGENT), id, 'deliver', { ...WORK, verification: VERIFY, partner_check: ON_SITE });
    const parent = await detail(env, id);
    expect(parent.status).toBe('accepted');
    expect(parent.partner_check).toBe('');
    const children = childrenOf(env, id);
    expect(children).toHaveLength(1);
    const child = await detail(env, children[0].id);
    expect(child.status).toBe('delivered');
    expect(child.partner_check).toBe(ON_SITE);
    expect(child.project_id).toBe(parent.project_id);
    expect(child.description).toContain(parent.code);
    expect(parent.verification).toContain(child.code);
    expect(parent.events.map((e) => e.kind)).toContain(SPLIT_EVENT);
  });

  it('never splits law, money or customer-data checks', async () => {
    const env = testEnv();
    await turnOn(env);
    const id = await started(env);
    await act(ctxOf(env, AGENT), id, 'deliver', { ...WORK, verification: VERIFY, partner_check: 'Anh An đối chiếu hoá đơn thanh toán tại quán.' });
    expect((await detail(env, id)).status).toBe('delivered');
    expect(childrenOf(env, id)).toEqual([]);
  });

  it('never splits the child itself again', async () => {
    const env = testEnv();
    await turnOn(env);
    const id = await started(env);
    await act(ctxOf(env, AGENT), id, 'deliver', { ...WORK, verification: VERIFY, partner_check: ON_SITE });
    const childId = childrenOf(env, id)[0].id;
    const row = { id: childId };
    expect(await planPartnerSplit(env, row, { verification: VERIFY, partnerCheck: ON_SITE, closes: false }, Date.now())).toBeNull();
  });

  it('falls back to the plain delivery when the child cannot be created, and says so', async () => {
    const env = testEnv();
    await turnOn(env);
    const id = await started(env);
    const row = (await env.DB.prepare('SELECT * FROM requests WHERE id = ?').bind(id).first<Record<string, unknown>>())!;
    const verified = { verification: VERIFY, partnerCheck: ON_SITE, closes: false };
    const plan = (await planPartnerSplit(env, row, verified, Date.now()))!;
    const failing = async () => { throw new Error('boom'); };
    const out = await splitPartnerCheck(ctxOf(env, AGENT), row, plan, verified, true, { createRequest: failing });
    expect(out.check).toEqual(verified);
    expect(out.childId).toBeNull();
    expect(out.events.map((e) => e.kind)).toEqual([SPLIT_FAILED_EVENT]);
  });

  it('cancels the child when the parent update is lost (undoSplit)', async () => {
    const env = testEnv();
    await turnOn(env);
    const id = await started(env);
    await act(ctxOf(env, AGENT), id, 'deliver', { ...WORK, verification: VERIFY, partner_check: ON_SITE });
    const childId = childrenOf(env, id)[0].id;
    await undoSplit(ctxOf(env, AGENT), childId, id);
    expect((await detail(env, childId)).status).toBe('cancelled');
  });

  it('does not split when the parent would not close anyway', async () => {
    const env = testEnv();
    await turnOn(env);
    const id = await started(env);
    const row = (await env.DB.prepare('SELECT * FROM requests WHERE id = ?').bind(id).first<Record<string, unknown>>())!;
    const verified = { verification: VERIFY, partnerCheck: ON_SITE, closes: false };
    const plan = (await planPartnerSplit(env, row, verified, Date.now()))!;
    const out = await splitPartnerCheck(ctxOf(env, AGENT), row, plan, verified, false);
    expect(out).toEqual({ check: verified, childId: null, events: [] });
  });
});

describe('RT-1533 evidence prefill on deliver', () => {
  const CRITERIA = 'Kiểm thử tự động đạt hết.\nCó công tắc bật tắt theo máy in.';
  const COVER2 = '\n1. Kiểm thử tự động đạt hết: đạt.\n2. Công tắc bật tắt theo máy in: đạt.';
  const TESTS = { command: 'pnpm vitest run', passed: 42, failed: 0 };

  it('is off by default: a delivery without boxes stores none', async () => {
    const env = testEnv();
    const id = await started(env, CRITERIA);
    await act(ctxOf(env, AGENT), id, 'deliver', { ...WORK, tests: TESTS, verification: 'Nơi kiểm tra: https://demo-pos.test' + COVER2, partner_check: ON_SITE });
    expect((await detail(env, id)).evidence_items).toEqual([]);
  });

  it('prefills the boxes it has evidence for, without refusing a delivery that sent none', async () => {
    const env = testEnv();
    await turnOn(env);
    const id = await started(env, CRITERIA);
    await act(ctxOf(env, AGENT), id, 'deliver', { ...WORK, tests: TESTS, verification: 'Nơi kiểm tra: https://demo-pos.test' + COVER2, partner_check: 'Anh An tự bấm công tắc trên máy in bếp tại quán.' });
    const d = await detail(env, id);
    expect(d.evidence_items).toHaveLength(2);
    expect(d.evidence_items[0].text).toContain('42 đạt, 0 lỗi');
    expect(d.evidence_items[1].text).toBe('');
    expect(d.events.map((e) => e.kind)).toContain(PREFILL_EVENT);
  });

  it('completes a box the team left empty, so the delivery is no longer refused for it', async () => {
    const env = testEnv();
    const off = await started(env, CRITERIA);
    await turnOn(env);
    const id = await started(env, CRITERIA);
    const evidence = [
      { criterion: 'Kiểm thử tự động đạt hết.', text: '' },
      { criterion: 'Có công tắc bật tắt theo máy in.', text: 'Màn hình cài đặt máy in bếp có công tắc mới, bật tắt được.' },
    ];
    await act(ctxOf(env, AGENT), id, 'deliver', { ...WORK, tests: TESTS, evidence, verification: 'Nơi kiểm tra: https://demo-pos.test' + COVER2 });
    const d = await detail(env, id);
    await setSetting(env, DELIVER_ASSIST_KEY, '', new Date().toISOString());
    await expect(act(ctxOf(env, AGENT), off, 'deliver', { ...WORK, tests: TESTS, evidence, verification: 'Nơi kiểm tra: https://demo-pos.test' + COVER2 }))
      .rejects.toThrow(/thiếu bằng chứng/);
    expect(d.evidence_items[0].text).toContain('42 đạt, 0 lỗi');
    expect(d.evidence_items[1].text).toContain('công tắc mới');
  });
});
