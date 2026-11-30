import { describe, expect, it } from 'vitest';
import type { AcceptFormDto, AutoEvidenceDto } from '../src/shared';
import type { Env } from '../src/env';
import { acceptForm } from '../src/services/acceptForm';
import { createRequest } from '../src/services/requests';
import { setSetting } from '../src/services/settings';
import { act } from '../src/services/workflow';
import { DICT } from '../web/src/i18n';
import {
  NOTE_MAX, acceptNote, acceptPayload, acceptProblems, evidenceCount, initialAcceptDraft, ownerAcceptAllDraft, type AcceptDraft,
} from '../web/src/pages/detail/acceptForm';
import { AGENT, COVERS, FEATURE, PARTNER, ctxOf, testEnv } from './d1';

/** RT-1440: the acceptance form's own rules (web/src/pages/detail/acceptForm.ts), and its payload against the server. */

const EVIDENCE: AutoEvidenceDto = {
  items: [
    { key: 'code', state: 'ok', detail: 'PR #12' },
    { key: 'deploy', state: 'ok', detail: 'abc1234' },
    { key: 'canary', state: 'pending', detail: 'đang theo dõi' },
    { key: 'tests', state: 'na', detail: 'không cần' },
    { key: 'work_log', state: 'ok', detail: '2 lần' },
    { key: 'ai_check', state: 'missing', detail: 'chưa kiểm' },
  ],
  complete: false, delivered_at: '2026-11-27T00:00:00Z', collected_at: '2026-11-27T00:05:00Z',
};

const FORM: AcceptFormDto = {
  criteria: ['In phiếu món', 'In phiếu tổng'], place: 'máy POS quầy 2',
  open_lines: [{ line: 2, criterion: 'In phiếu tổng', needed: 'Ảnh phiếu tổng.' }], no_verdict: false, check_id: 7,
  ai_gate: 'refuse', partner_check: 'Bếp in thử 1 order.', partner_gate: 'refuse', reason_min: 10,
  evidence: EVIDENCE, evidence_accept: true,
};

const filled = (form: AcceptFormDto): AcceptDraft => ({
  ...initialAcceptDraft(form),
  checks: form.criteria.map((_, i) => ({ met: true, note: i === 0 ? 'ra đủ 3 phiếu' : '' })),
  waivers: Object.fromEntries(form.open_lines.map((l) => [l.line, 'Đã xem phiếu tổng tận mắt tại quầy.'])),
  waiverReason: form.no_verdict ? 'Kiểm AI chưa chạy, đã thử tay tại quầy.' : '',
  confirmation: form.partner_check ? 'Chị Lan ở bếp in thử 1 order, ra đủ phiếu.' : '',
});

describe('the acceptance form draft', () => {
  it('starts from the place the team named, with no criterion ticked', () => {
    const draft = initialAcceptDraft(FORM);
    expect(draft.place).toBe('máy POS quầy 2');
    expect(draft.checks).toEqual([{ met: false, note: '' }, { met: false, note: '' }]);
  });

  it('lists every field still missing, in the order the form reads', () => {
    const draft = { ...initialAcceptDraft(FORM), place: ' ' };
    const problems = acceptProblems(FORM, draft);
    expect([...problems.keys()]).toEqual(['place', 'crit.0', 'crit.1', 'waiver.2', 'confirmation']);
    for (const problem of problems.values()) expect(Object.hasOwn(DICT, problem.key)).toBe(true);
    expect(acceptProblems(FORM, filled(FORM)).size).toBe(0);
  });

  it('asks no reason for a gate that only flags, and nothing for one that is off', () => {
    const flag: AcceptFormDto = { ...FORM, ai_gate: 'flag', partner_gate: 'flag', no_verdict: true };
    const draft = { ...filled(flag), waivers: {}, waiverReason: '', confirmation: '' };
    expect(acceptProblems(flag, draft).size).toBe(0);
    const off: AcceptFormDto = { ...FORM, ai_gate: 'off', open_lines: [], partner_check: '', partner_gate: 'off' };
    expect(acceptProblems(off, filled(off)).size).toBe(0);
  });

  it('asks a reason when the AI check has no verdict and refuses a note past the limit', () => {
    const noVerdict: AcceptFormDto = { ...FORM, open_lines: [], no_verdict: true };
    expect([...acceptProblems(noVerdict, { ...filled(noVerdict), waiverReason: 'ngắn' }).keys()]).toEqual(['waiver_reason']);
    expect([...acceptProblems(FORM, { ...filled(FORM), note: 'x'.repeat(NOTE_MAX) }).keys()]).toEqual(['note']);
  });

  it('writes the place, every criterion and the on-site check into the note', () => {
    expect(acceptNote(FORM, { ...filled(FORM), note: 'Cảm ơn đội.' })).toBe([
      'Nơi kiểm tra: máy POS quầy 2',
      'Tiêu chí:',
      '1. In phiếu món: đạt — ra đủ 3 phiếu',
      '2. In phiếu tổng: đạt',
      'Phần cần kiểm tra tại chỗ: Chị Lan ở bếp in thử 1 order, ra đủ phiếu.',
      'Cảm ơn đội.',
    ].join('\n'));
  });

  it('sends waivers, the confirmation and the screenshots as their own fields', () => {
    const file = { id: 'f1', filename: 'phieu.jpg' } as AcceptDraft['files'][number];
    const payload = acceptPayload(FORM, { ...filled(FORM), files: [file] });
    expect(payload).toMatchObject({
      action: 'accept', waivers: [{ line: 2, reason: 'Đã xem phiếu tổng tận mắt tại quầy.' }],
      partner_confirmation: 'Chị Lan ở bếp in thử 1 order, ra đủ phiếu.', attachment_ids: ['f1'],
    });
    expect(payload).not.toHaveProperty('waiver_reason');
    const bare = acceptPayload(FORM, { ...filled(FORM), waivers: { 2: 'ngắn' }, confirmation: '' });
    expect(bare).not.toHaveProperty('waivers');
    expect(bare).not.toHaveProperty('partner_confirmation');
    expect(bare).not.toHaveProperty('attachment_ids');
  });

  it('counts only the evidence items that are needed', () => {
    expect(evidenceCount(EVIDENCE)).toEqual({ done: 3, total: 5 });
  });

  it('is accepted by the server once every field is filled, with both gates refusing', async () => {
    const env: Env = testEnv();
    const at = new Date().toISOString();
    await setSetting(env, 'accept_ai_gate', 'refuse', at);
    await setSetting(env, 'partner_check_gate', 'refuse', at);
    const agent = ctxOf(env, AGENT);
    const made = await createRequest(agent, FEATURE, { ownerDirect: true });
    await act(agent, made.id, 'start');
    await act(agent, made.id, 'deliver', { solution: 'Thêm phiếu món.', result: 'In ra đủ phiếu.' });
    const db = (env.DB as unknown as { raw: { prepare: (sql: string) => { run: (...a: unknown[]) => unknown } } }).raw;
    db.prepare("UPDATE requests SET verification = ?, partner_check = 'Bếp in thử 1 order tại cửa hàng.' WHERE id = ?")
      .run(`Nơi kiểm tra: máy POS quầy 2\nĐã in thử 1 order.${COVERS}`, made.id);
    const partner = ctxOf(env, PARTNER);
    const form = await acceptForm(partner, made.id);
    expect(form).toMatchObject({ ai_gate: 'refuse', partner_gate: 'refuse', partner_check: 'Bếp in thử 1 order tại cửa hàng.' });
    const draft = filled(form);
    expect(acceptProblems(form, draft).size).toBe(0);
    const done = await act(partner, made.id, 'accept', acceptPayload(form, draft));
    expect(done.status).toBe('accepted');
  });
});

describe('ownerAcceptAllDraft (one-button owner accept)', () => {
  it('fills every field the gates ask for, so no problem is left and the payload carries the owner reasons', () => {
    const form: AcceptFormDto = { ...FORM, partner_check: 'Thử trên PDA thật', partner_gate: 'refuse', ai_gate: 'refuse', no_verdict: true };
    const draft = ownerAcceptAllDraft(form, 'owner@x');
    expect(acceptProblems(form, draft).size).toBe(0);
    const payload = acceptPayload(form, draft);
    expect(payload.waivers?.map((w) => w.line)).toEqual(form.open_lines.map((o) => o.line));
    expect(payload.partner_confirmation).toContain('owner@x');
    expect(payload.waiver_reason).toContain('owner@x');
  });
});
