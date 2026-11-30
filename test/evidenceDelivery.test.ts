// Evidence per acceptance criterion (RT-0396): delivery validation, file ownership, AI review overrides, access log.
import { describe, expect, it } from 'vitest';
import { evidenceProblem, evidenceProblems, toItem, type EvidenceItem } from '../src/shared';
import { evidenceLines } from '../src/ai/acceptPrompt';
import { runAcceptCheck } from '../src/services/acceptCheck';
import { effectiveVerdict, overrideAcceptRow } from '../src/services/acceptReview';
import { openAttachment } from '../src/services/files';
import { createRequest, getRequest } from '../src/services/requests';
import { act } from '../src/services/workflow';
import { AGENT, FEATURE, OWNER, PARTNER, ctxOf } from './d1';
import { fakeClient, loopEnv, raw, reply } from './acceptKit';

const [C1, C2] = FEATURE.acceptance_criteria.split('\n');
const box = (criterion: string, patch: Partial<EvidenceItem> = {}): EvidenceItem => ({
  criterion, na: false, text: 'Nơi kiểm tra: máy in bếp chi nhánh 2, thấy đủ phiếu.', links: [], attachment_ids: [], ...patch,
});
const BASE = { solution: 'Thêm phiếu món sau phiếu tổng.', result: 'In ra 1 phiếu tổng và 3 phiếu món.' };

async function started(env: ReturnType<typeof loopEnv>): Promise<number> {
  const created = await createRequest(ctxOf(env, PARTNER), FEATURE);
  await act(ctxOf(env, OWNER), created.id, 'approve', {});
  await act(ctxOf(env, AGENT), created.id, 'start', {});
  return created.id;
}

function draftFile(env: ReturnType<typeof loopEnv>, requestId: number, id: string, by: string): void {
  raw(env).exec(`INSERT INTO attachments (id, request_id, comment_id, draft, filename, content_type, size, r2_key, uploaded_by, created_at)
    VALUES ('${id}', ${requestId}, NULL, 1, 'phieu.png', 'image/png', 3, 'k/${id}', '${by}', '2026-11-21T10:00:00.000Z')`);
}

describe('evidence boxes (RT-0396)', () => {
  it('flags an empty box, a short note, a bad link and a not-applicable box without reason', () => {
    expect(evidenceProblem(undefined)).toContain('Không áp dụng');
    expect(evidenceProblem(box('a', { text: '' }))).toContain('Cần bằng chứng');
    expect(evidenceProblem(box('a', { text: 'đã xem' }))).toContain('cụ thể hơn');
    expect(evidenceProblem(box('a', { text: '', links: ['javascript:alert(1)'] }))).toContain('https://');
    expect(evidenceProblem(box('a', { na: true, text: 'không' }))).toContain('lý do');
    expect(evidenceProblem(box('a', { text: '', links: ['https://rt.hubsite.example/x'] }))).toBe('');
    expect([...evidenceProblems(['a', 'b'], [box('a')]).keys()]).toEqual([1]);
  });

  it('normalises untrusted input and drops what is not a box', () => {
    expect(toItem('x')).toBeNull();
    expect(toItem({ criterion: ' a ', na: 'yes', text: 5, links: ['https://a.b', 3], attachment_ids: [] }))
      .toMatchObject({ criterion: 'a', na: false, links: ['https://a.b'] });
  });
});

describe('delivery with evidence (RT-0396)', () => {
  it('refuses a delivery with a missing box and names it', async () => {
    const env = loopEnv();
    const id = await started(env);
    await expect(act(ctxOf(env, AGENT), id, 'deliver', { ...BASE, evidence: [box(C1)] }))
      .rejects.toMatchObject({ fields: { 'evidence.1': expect.stringContaining('Không áp dụng') } });
  });

  it('keeps the boxes, aligned to the criteria, and posts the evidence drafts with the delivery', async () => {
    const env = loopEnv();
    const id = await started(env);
    const file = '00000000-0000-4000-8000-0000000003a1';
    draftFile(env, id, file, AGENT.id);
    await act(ctxOf(env, AGENT), id, 'deliver', {
      ...BASE, evidence: [box(C2, { na: true, text: 'Chi nhánh chỉ có một máy in.' }), box(C1, { text: '', attachment_ids: [file] })],
    });
    const detail = await getRequest(ctxOf(env, OWNER), id);
    expect(detail.evidence_items.map((i) => i.criterion)).toEqual([C1, C2]);
    expect(detail.evidence_items[0].attachment_ids).toEqual([file]);
    expect(detail.attachments.find((f) => f.id === file)).toBeTruthy();
  });

  it('refuses a file uploaded by someone else or to another request', async () => {
    const env = loopEnv();
    const id = await started(env);
    const other = await started(env);
    const foreign = '00000000-0000-4000-8000-0000000003a2';
    draftFile(env, other, foreign, AGENT.id);
    await expect(act(ctxOf(env, AGENT), id, 'deliver', { ...BASE, evidence: [box(C1, { attachment_ids: [foreign] }), box(C2)] }))
      .rejects.toMatchObject({ message: expect.stringContaining('không thuộc yêu cầu này') });
    const partnerDraft = '00000000-0000-4000-8000-0000000003a3';
    draftFile(env, id, partnerDraft, PARTNER.id);
    await expect(act(ctxOf(env, AGENT), id, 'deliver', { ...BASE, evidence: [box(C1, { attachment_ids: [partnerDraft] }), box(C2)] }))
      .rejects.toMatchObject({ message: expect.stringContaining('không thuộc yêu cầu này') });
  });

  it('gives the AI check the boxes as untrusted data', () => {
    const lines = evidenceLines([box(C1), box(C2, { na: true, text: 'Không có máy in thứ hai.' })], []).join('\n');
    expect(lines).toContain(C1);
    expect(lines).toContain('Không áp dụng');
  });
});

describe('AI acceptance review per box (RT-0396)', () => {
  it('shows the verdict per criterion; the owner can correct or dismiss it with a reason', async () => {
    const env = loopEnv();
    const id = await started(env);
    await act(ctxOf(env, AGENT), id, 'deliver', { ...BASE, evidence: [box(C1), box(C2)] });
    await runAcceptCheck(env, Date.now(), fakeClient([reply([{ name: C1 }, { name: C2, status: 'needs_evidence' }])]).client);
    const before = (await getRequest(ctxOf(env, OWNER), id)).accept_review!;
    expect(before.rows.map((r) => r.status)).toEqual(['met', 'needs_evidence']);
    expect(before.effective).toBe('missing_evidence');
    expect(before.can_override).toBe(true);

    await expect(overrideAcceptRow(ctxOf(env, OWNER), id, { check_id: before.check_id, index: 1, decision: 'met', note: '' }))
      .rejects.toMatchObject({ fields: { note: expect.any(String) } });
    await expect(overrideAcceptRow(ctxOf(env, AGENT), id, { check_id: before.check_id, index: 1, decision: 'met', note: 'Đã xem tại chỗ.' }))
      .rejects.toBeTruthy();

    const fixed = await overrideAcceptRow(ctxOf(env, OWNER), id, { check_id: before.check_id, index: 1, decision: 'dismissed', note: 'Đã xem tại chỗ.' });
    expect(fixed.accept_review!.rows[1].override?.decision).toBe('dismissed');
    expect(fixed.accept_review!.effective).toBe('pass');
    const cleared = await overrideAcceptRow(ctxOf(env, PARTNER), id, { check_id: before.check_id, index: 1, decision: 'cleared', note: '' });
    expect(cleared.accept_review!.rows[1].override).toBeNull();
    expect(cleared.accept_review!.effective).toBe('missing_evidence');
  });

  it('effective verdict: a not-met row fails, a dismissed row counts as met', () => {
    const none = null;
    expect(effectiveVerdict([{ status: 'met', override: none }, { status: 'not_met', override: none }])).toBe('fail');
    expect(effectiveVerdict([{ status: 'needs_evidence', override: { decision: 'dismissed', note: 'x', actor: 'a', at: '' } }])).toBe('pass');
  });
});

describe('evidence file access log (RT-0396)', () => {
  it('records who opened a file, once per hour', async () => {
    const env = loopEnv();
    const id = await started(env);
    const file = '00000000-0000-4000-8000-0000000003a4';
    draftFile(env, id, file, AGENT.id);
    await env.FILES.put(`k/${file}`, new Uint8Array([1, 2, 3]).buffer as ArrayBuffer);
    raw(env).exec(`UPDATE attachments SET draft = 0 WHERE id = '${file}'`);
    await openAttachment(ctxOf(env, OWNER), file, false);
    await openAttachment(ctxOf(env, OWNER), file, false);
    const rows = raw(env).prepare(`SELECT * FROM file_access WHERE attachment_id = ?`).all(file);
    expect(rows).toHaveLength(1);
  });
});
