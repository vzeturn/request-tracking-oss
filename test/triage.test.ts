import { describe, expect, it } from 'vitest';
import type { Triager, TriageCache } from '../src/ai/triager';
import type { TriageVerdict } from '../src/shared';
import type { Send } from '../src/services/ops';
import { createRequest, getRequest, updateContent } from '../src/services/requests';
import { cachePlan, runTriage } from '../src/services/triage';
import { act, answerOption } from '../src/services/workflow';
import { saveKnowledge } from '../src/services/knowledge';
import type { Env } from '../src/env';
import { AGENT, FEATURE, OWNER, PARTNER, ctxOf, testEnv as baseEnv } from './d1';

// These tests pin the reading itself; auto-approval (on by default since RT-0419) has its own tests.
const testEnv = (overrides: Partial<Env> = {}): Env => baseEnv({ TRIAGE_AUTO_APPROVE: '0', ...overrides });

const VERDICT: TriageVerdict = {
  summary: 'Bếp cần phiếu riêng cho từng món sau phiếu tổng.', completeness: 'ready', questions: [],
  suggested_type: 'feature', suggested_priority: 'normal', suggested_severity: 'none', tier: 'standard', estimate_hours: 3.26, related: [],
  risks: '', recommendation: 'approve', reason: 'Yêu cầu rõ, có tiêu chí nghiệm thu.',
  duplicate_of: null, covers_more: false, compliance: 'ok', compliance_note: '',
  quick_answers: [], proposed_title: 'In phiếu món riêng cho bếp', proposed_description: 'Sau phiếu tổng, in thêm phiếu riêng từng món.',
  proposed_criteria: ['Gọi 2 món thì bếp nhận 2 phiếu riêng'], handling: 'code',
};

/** A hand-written reviewer: answers with the given verdicts in turn and remembers what it was shown. */
function fakeTriager(answers: Array<Partial<TriageVerdict> | null | Error>, costUsd = 0.08) {
  const briefs: string[] = [];
  const caches: Array<TriageCache | undefined> = [];
  const triager: Triager = async (brief) => {
    briefs.push(`${brief.shared}\n${brief.recent}\n${brief.request}`);
    caches.push(brief.cache);
    const answer = answers[Math.min(briefs.length - 1, answers.length - 1)];
    if (answer instanceof Error) throw answer;
    return { verdict: answer ? { ...VERDICT, ...answer } : null, model: 'fake', inputTokens: 1000, outputTokens: 500, costUsd };
  };
  return { triager, briefs, caches };
}

const outbox = () => {
  const sent: string[] = [];
  const send: Send = async (content) => { sent.push(content); };
  return { sent, send };
};

describe('AI pre-review', () => {
  it('reads a waiting request once and shows the assessment to the team only', async () => {
    const env = testEnv();
    const other = await createRequest(ctxOf(env, PARTNER), { ...FEATURE, title: 'In phiếu món cho quầy bar' });
    const created = await createRequest(ctxOf(env, PARTNER), FEATURE);
    const { triager, briefs } = fakeTriager([{ related: [other.id, 999] }]);
    const { send } = outbox();

    expect(await runTriage(env, Date.now(), triager, send)).toMatchObject({ read: 2, asked: 0, failed: 0 });
    expect(await runTriage(env, Date.now(), triager, send)).toMatchObject({ read: 0 });
    expect(briefs).toHaveLength(2);
    const brief = briefs.find((b) => b.includes(created.code))!;
    expect(brief).toContain(FEATURE.description);
    expect(brief).toContain('In phiếu món cho quầy bar');
    expect(brief).not.toContain(PARTNER.id);

    const seen = await getRequest(ctxOf(env, OWNER), created.id);
    expect(seen.status).toBe('submitted');
    expect(seen.triage).toMatchObject({ recommendation: 'approve', estimate_hours: 3.3, related: [other.id], asked: false });
    expect((await getRequest(ctxOf(env, AGENT), created.id)).triage).not.toBeNull();
    expect((await getRequest(ctxOf(env, PARTNER), created.id)).triage).toBeNull();
  });

  it('asks the requester once when a request cannot start, then reads the answer', async () => {
    const env = testEnv();
    const partner = ctxOf(env, PARTNER);
    const created = await createRequest(partner, FEATURE);
    const blocked = { completeness: 'blocked', recommendation: 'ask', questions: ['Máy in nào cần in phiếu món?', ' '] } as const;
    const { triager, briefs } = fakeTriager([blocked, {}]);
    const { send } = outbox();

    expect(await runTriage(env, Date.now(), triager, send)).toMatchObject({ read: 1, asked: 1 });
    let seen = await getRequest(ctxOf(env, OWNER), created.id);
    expect(seen.status).toBe('needs_info');
    expect(seen.triage).toMatchObject({ asked: true, questions: ['Máy in nào cần in phiếu món?'] });
    expect(seen.comments.at(-1)!.body).toContain('1. Máy in nào cần in phiếu món?');

    await act(partner, created.id, 'resubmit', { note: 'Máy in bếp nóng và bếp lạnh.' });
    expect(await runTriage(env, Date.now(), triager, send)).toMatchObject({ read: 1, asked: 0 });
    expect(briefs[1]).toContain('Máy in bếp nóng và bếp lạnh.');
    seen = await getRequest(ctxOf(env, OWNER), created.id);
    expect(seen.status).toBe('submitted');
  });

  it('asks a second round after the answer, offers one-tap answers, then hands over to the owner (RT-0159)', async () => {
    const env = testEnv({ ANTHROPIC_API_KEY: 'test-key' });
    const partner = ctxOf(env, PARTNER);
    const created = await createRequest(partner, FEATURE);
    const blocked = {
      completeness: 'blocked', recommendation: 'ask', questions: ['Phiếu in ở máy nào?'],
      quick_answers: ['Bếp nóng', 'Bếp lạnh', 'Bếp nóng', ' ', 'Quầy bar'],
    } as const;
    const { triager } = fakeTriager([blocked, blocked, blocked]);
    const { send } = outbox();
    expect((await getRequest(partner, created.id)).intake).toBe('reading');

    expect(await runTriage(env, Date.now(), triager, send)).toMatchObject({ read: 1, asked: 1 });
    let seen = await getRequest(partner, created.id);
    expect(seen.status).toBe('needs_info');
    expect(seen.waiting_options).toEqual(['Bếp nóng', 'Bếp lạnh', 'Quầy bar']);
    expect(seen.intake).toBeNull();

    // One tap answers and sends it back; the AI reads it again and may ask once more.
    seen = await answerOption(partner, created.id, 1);
    expect(seen.status).toBe('submitted');
    expect(seen.waiting_options).toEqual([]);
    expect(seen.comments.at(-1)!.body).toBe('Chọn: Bếp lạnh');
    expect(await runTriage(env, Date.now(), triager, send)).toMatchObject({ read: 1, asked: 1 });
    seen = await getRequest(partner, created.id);
    expect(seen.status).toBe('needs_info');
    expect(seen.comments.at(-1)!.body).toContain('còn thiếu thêm');

    // After two rounds it goes to the owner as it is, with the normalised proposal ready.
    await act(partner, created.id, 'resubmit', { note: 'Cả hai bếp đều cần.' });
    expect(await runTriage(env, Date.now(), triager, send)).toMatchObject({ read: 1, asked: 0 });
    seen = await getRequest(ctxOf(env, OWNER), created.id);
    expect(seen.status).toBe('submitted');
    expect(seen.intake).toBe('with_owner');
    expect(seen.triage).toMatchObject({ proposed_title: 'In phiếu món riêng cho bếp', proposed_criteria: ['Gọi 2 món thì bếp nhận 2 phiếu riêng'] });
  });

  it('offers one-tap answers only for a single question', async () => {
    const env = testEnv();
    const created = await createRequest(ctxOf(env, PARTNER), FEATURE);
    const { triager } = fakeTriager([{ completeness: 'blocked', questions: ['Máy in nào?', 'In mấy liên?'], quick_answers: ['A', 'B'] }]);
    await runTriage(env, Date.now(), triager, outbox().send);
    const seen = await getRequest(ctxOf(env, OWNER), created.id);
    expect(seen.status).toBe('needs_info');
    expect(seen.waiting_options).toEqual([]);
    expect(seen.triage!.quick_answers).toEqual([]);
  });

  it('tells the requester the request is with the owner when the AI is off or failed for good', async () => {
    const env = testEnv({ ANTHROPIC_API_KEY: '' });
    const created = await createRequest(ctxOf(env, PARTNER), FEATURE);
    expect((await getRequest(ctxOf(env, PARTNER), created.id)).intake).toBe('with_owner');
  });

  it('only advises when asking is switched off', async () => {
    const env = testEnv({ TRIAGE_AUTO_ASK: '0' });
    const created = await createRequest(ctxOf(env, PARTNER), FEATURE);
    const { triager } = fakeTriager([{ completeness: 'blocked', questions: ['Máy in nào?'] }]);
    expect(await runTriage(env, Date.now(), triager, outbox().send)).toMatchObject({ read: 1, asked: 0 });
    expect((await getRequest(ctxOf(env, OWNER), created.id)).status).toBe('submitted');
  });

  it('leaves approved work alone and does nothing without a key', async () => {
    const env = testEnv();
    await createRequest(ctxOf(env, AGENT), FEATURE, { ownerDirect: true });
    const { triager, briefs } = fakeTriager([{}]);
    expect(await runTriage(env, Date.now(), triager, outbox().send)).toMatchObject({ read: 0, skipped: '' });
    await createRequest(ctxOf(env, PARTNER), FEATURE);
    expect(await runTriage(env, Date.now(), null, outbox().send)).toMatchObject({ read: 0, skipped: 'no_key' });
    expect(briefs).toHaveLength(0);
  });

  it('stops for the month at the spending cap and says so once', async () => {
    const env = testEnv({ TRIAGE_MONTHLY_USD: '0.1' });
    const partner = ctxOf(env, PARTNER);
    for (const title of ['Yêu cầu thứ nhất về in phiếu', 'Yêu cầu thứ hai về in phiếu', 'Yêu cầu thứ ba về in phiếu']) await createRequest(partner, { ...FEATURE, title });
    const { triager, briefs } = fakeTriager([{}], 0.06);
    const { sent, send } = outbox();
    const now = Date.now();
    expect(await runTriage(env, now, triager, send)).toMatchObject({ read: 2, skipped: '' });
    expect(await runTriage(env, now, triager, send)).toMatchObject({ read: 0, skipped: 'budget' });
    expect(await runTriage(env, now, triager, send)).toMatchObject({ read: 0, skipped: 'budget' });
    expect(briefs).toHaveLength(2);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain('hết hạn mức');
  });

  it('records a failure, retries it later and gives up after three attempts', async () => {
    const env = testEnv();
    const created = await createRequest(ctxOf(env, PARTNER), FEATURE);
    const { triager, briefs } = fakeTriager([new Error('529 overloaded')]);
    const { send } = outbox();
    const now = Date.now();
    expect(await runTriage(env, now, triager, send)).toMatchObject({ read: 0, failed: 1 });
    expect(await runTriage(env, now + 60_000, triager, send)).toMatchObject({ failed: 0 });
    expect(await runTriage(env, now + 31 * 60_000, triager, send)).toMatchObject({ failed: 1 });
    expect(await runTriage(env, now + 62 * 60_000, triager, send)).toMatchObject({ failed: 1 });
    expect(await runTriage(env, now + 93 * 60_000, triager, send)).toMatchObject({ failed: 0 });
    expect(briefs).toHaveLength(3);
    expect((await getRequest(ctxOf(env, OWNER), created.id)).triage).toBeNull();
  });

  it('reads a request again when its content changes, and keeps a refusal as no assessment', async () => {
    const env = testEnv();
    const partner = ctxOf(env, PARTNER);
    const created = await createRequest(partner, FEATURE);
    const { triager, briefs } = fakeTriager([null, { recommendation: 'discuss' }]);
    const { send } = outbox();
    expect(await runTriage(env, Date.now(), triager, send)).toMatchObject({ read: 1 });
    expect((await getRequest(ctxOf(env, OWNER), created.id)).triage).toBeNull();
    await new Promise((resolve) => setTimeout(resolve, 5));
    await updateContent(partner, created.id, { ...FEATURE, description: `${FEATURE.description} Áp dụng cho cả quầy bar.` });
    expect(await runTriage(env, Date.now(), triager, send)).toMatchObject({ read: 1 });
    expect(briefs[1]).toContain('quầy bar');
    expect((await getRequest(ctxOf(env, OWNER), created.id)).triage).toMatchObject({ recommendation: 'discuss' });
  });

  it('applies its classification without counting as an edit, and reads the project brief', async () => {
    const env = testEnv();
    const created = await createRequest(ctxOf(env, PARTNER), { ...FEATURE, priority: 'urgent' });
    await saveKnowledge(ctxOf(env, AGENT), { project_id: FEATURE.project_id, summary: 'Phân hệ bếp in phiếu theo trạm.' });
    const { triager, briefs } = fakeTriager([{ suggested_type: 'bug', suggested_priority: 'high', suggested_severity: 'major', estimate_hours: 2 }]);
    const { send } = outbox();

    expect(await runTriage(env, Date.now(), triager, send)).toMatchObject({ read: 1 });
    expect(briefs[0]).toContain('Phân hệ bếp in phiếu theo trạm.');
    const seen = await getRequest(ctxOf(env, OWNER), created.id);
    expect(seen).toMatchObject({ type: 'bug', priority: 'high', severity: 'major', estimate_hours: 2, updated_at: created.updated_at });
    expect(seen.events.find((e) => e.kind === 'ai_classified')?.detail).toContain('Ưu tiên');
    // Same updated_at: the change is not an edit, so nothing is read again.
    expect(await runTriage(env, Date.now(), triager, send)).toMatchObject({ read: 0 });
  });

  it('sends a confirmed emergency straight to work, but not a claimed one or one it cannot start', async () => {
    const env = testEnv();
    const partner = ctxOf(env, PARTNER);
    const critical = await createRequest(partner, { ...FEATURE, title: 'Thu ngân không thanh toán được', priority: 'urgent' });
    const claimed = await createRequest(partner, { ...FEATURE, title: 'Đổi màu nút in phiếu', priority: 'urgent' });
    const unclear = await createRequest(partner, { ...FEATURE, title: 'Lỗi gì đó ở bếp', priority: 'urgent' });
    const triager: Triager = async (brief) => {
      const verdict: TriageVerdict = brief.request.includes(critical.code)
        ? { ...VERDICT, suggested_type: 'bug', suggested_priority: 'urgent', suggested_severity: 'critical' }
        : brief.request.includes(unclear.code)
          ? { ...VERDICT, suggested_type: 'bug', suggested_priority: 'urgent', suggested_severity: 'blocker', completeness: 'blocked', recommendation: 'ask', questions: ['Lỗi ở màn hình nào?'] }
          : { ...VERDICT, suggested_priority: 'low' };
      return { verdict, model: 'fake', inputTokens: 1, outputTokens: 1, costUsd: 0.01 };
    };

    // Two readings per run: urgent requests first, in the order they came in.
    expect(await runTriage(env, Date.now(), triager, outbox().send)).toMatchObject({ read: 2, fast: 1, asked: 0 });
    expect(await runTriage(env, Date.now(), triager, outbox().send)).toMatchObject({ read: 1, fast: 0, asked: 1 });
    const fast = await getRequest(ctxOf(env, OWNER), critical.id);
    expect(fast).toMatchObject({ status: 'approved', severity: 'critical' });
    expect(fast.comments.at(-1)!.body).toContain('khẩn cấp');
    expect((await getRequest(ctxOf(env, OWNER), claimed.id)).status).toBe('submitted');
    expect((await getRequest(ctxOf(env, OWNER), unclear.id)).status).toBe('needs_info');
  });

  it('keeps an emergency with a compliance concern for the owner and says why', async () => {
    const env = testEnv();
    const created = await createRequest(ctxOf(env, PARTNER), FEATURE);
    const { triager } = fakeTriager([{
      suggested_type: 'bug', suggested_priority: 'urgent', suggested_severity: 'blocker', compliance: 'violation',
      compliance_note: 'Sửa hoá đơn đã phát hành trái Nghị định 123/2020.', recommendation: 'reject',
    }]);
    expect(await runTriage(env, Date.now(), triager, outbox().send)).toMatchObject({ read: 1, fast: 0 });
    const seen = await getRequest(ctxOf(env, OWNER), created.id);
    expect(seen.status).toBe('submitted');
    expect(seen.triage).toMatchObject({ compliance: 'violation', compliance_note: expect.stringContaining('123/2020') });
  });

  it('merges a duplicate into the request that covers more', async () => {
    const env = testEnv();
    const first = await createRequest(ctxOf(env, PARTNER), { ...FEATURE, title: 'In phiếu món cho bếp nóng' });
    const second = await createRequest(ctxOf(env, PARTNER), FEATURE);
    const triager: Triager = async (brief) => {
      const mine = brief.request.includes(second.code);
      const verdict: TriageVerdict = mine ? { ...VERDICT, duplicate_of: first.id, covers_more: true } : VERDICT;
      return { verdict, model: 'fake', inputTokens: 1, outputTokens: 1, costUsd: 0.01 };
    };
    expect(await runTriage(env, Date.now(), triager, outbox().send)).toMatchObject({ read: 2, merged: 1 });
    expect(await getRequest(ctxOf(env, OWNER), first.id)).toMatchObject({ status: 'cancelled', merged_into: second.id });
    expect((await getRequest(ctxOf(env, OWNER), second.id)).status).toBe('submitted');
  });

  it('leaves duplicates alone when auto-merge is switched off', async () => {
    const env = testEnv({ TRIAGE_AUTO_MERGE: '0' });
    const first = await createRequest(ctxOf(env, PARTNER), FEATURE);
    await createRequest(ctxOf(env, PARTNER), FEATURE);
    const { triager } = fakeTriager([{ duplicate_of: first.id, covers_more: true }]);
    expect(await runTriage(env, Date.now(), triager, outbox().send)).toMatchObject({ merged: 0 });
    expect((await getRequest(ctxOf(env, OWNER), first.id)).status).toBe('submitted');
  });

  it('leaves an emergency for the owner when fast-track is switched off', async () => {
    const env = testEnv({ TRIAGE_FAST_TRACK: '0' });
    const created = await createRequest(ctxOf(env, PARTNER), FEATURE);
    const { triager } = fakeTriager([{ suggested_type: 'bug', suggested_priority: 'urgent', suggested_severity: 'blocker' }]);
    expect(await runTriage(env, Date.now(), triager, outbox().send)).toMatchObject({ read: 1, fast: 0 });
    expect((await getRequest(ctxOf(env, OWNER), created.id)).status).toBe('submitted');
  });

  it('keeps the earlier verdict when a request is touched but its content is unchanged (RT-0175)', async () => {
    const env = testEnv();
    const created = await createRequest(ctxOf(env, PARTNER), FEATURE);
    const { triager, briefs } = fakeTriager([{}]);
    expect(await runTriage(env, Date.now(), triager, outbox().send)).toMatchObject({ read: 1 });
    const db = (env.DB as unknown as { raw: { exec: (sql: string) => void } }).raw;
    db.exec(`UPDATE requests SET priority = 'high', updated_at = '2099-01-01T00:00:00.000Z' WHERE id = ${created.id}`);
    expect(await runTriage(env, Date.now(), triager, outbox().send)).toMatchObject({ read: 0, reused: 1 });
    expect(briefs).toHaveLength(1);
    const rows = await env.DB.prepare('SELECT request_updated_at, state FROM triage WHERE request_id = ?').bind(created.id).all();
    expect(rows.results).toEqual([{ request_updated_at: '2099-01-01T00:00:00.000Z', state: 'ok' }]);
    expect((await getRequest(ctxOf(env, OWNER), created.id)).triage).toMatchObject({ recommendation: 'approve' });

    db.exec(`UPDATE requests SET description = 'Nội dung mới hoàn toàn', updated_at = '2099-01-02T00:00:00.000Z' WHERE id = ${created.id}`);
    expect(await runTriage(env, Date.now(), triager, outbox().send)).toMatchObject({ read: 1, reused: 0 });
    expect(briefs).toHaveLength(2);
  });

  it('caches only when a read within the hour is likely, the project block only for the same project (RT-0175)', async () => {
    const env = testEnv();
    const lone = await createRequest(ctxOf(env, PARTNER), FEATURE);
    const first = fakeTriager([{}]);
    await runTriage(env, Date.now(), first.triager, outbox().send);
    expect(first.caches).toEqual([undefined]);

    await createRequest(ctxOf(env, PARTNER), { ...FEATURE, title: 'Yêu cầu A' });
    await createRequest(ctxOf(env, PARTNER), { ...FEATURE, title: 'Yêu cầu B' });
    const burst = fakeTriager([{}]);
    await runTriage(env, Date.now(), burst.triager, outbox().send);
    expect(burst.caches).toEqual([{ system: true, project: true }, { system: true, project: true }]);

    const elsewhere = { id: 9999, project_id: 'another-project' };
    expect(await cachePlan(env, elsewhere, [], Date.now())).toEqual({ system: true, project: false });
    expect(await cachePlan(env, { id: lone.id, project_id: FEATURE.project_id }, [], Date.now() + 2 * 3600_000)).toBeUndefined();
  });
});
