import { describe, expect, it } from 'vitest';
import { overallOf, toVerdict, type Criterion } from '../src/ai/acceptCheck';
import type { OpsClient, OpsResponse } from '../src/ai/opsAgent';
import type { Env } from '../src/env';
import { recheckAcceptance, runAcceptCheck } from '../src/services/acceptCheck';
import { partnerAsk, routeOf, verdictTable } from '../src/services/acceptVerdict';
import { runAutoAccept } from '../src/services/autoAccept';
import { computeScorecard } from '../src/services/improveScore';
import { createRequest, getRequest } from '../src/services/requests';
import { setSetting } from '../src/services/settings';
import { act } from '../src/services/workflow';
import { AGENT, FEATURE, OWNER, PARTNER, ctxOf, testEnv } from './d1';

type Raw = { exec: (sql: string) => void; prepare: (sql: string) => { get: (...a: unknown[]) => unknown; all: (...a: unknown[]) => unknown[] } };
const raw = (env: Env): Raw => (env.DB as unknown as { raw: Raw }).raw;
const HOUR = 3_600_000;
const loopEnv = (): Env => testEnv({ ANTHROPIC_API_KEY: 'sk-test' });

const MET: Criterion = { criterion: 'Có bộ cài mới', status: 'met', evidence: 'Tệp bo-cai-2.1.zip đính kèm, ghi rõ phiên bản.', needed: '', provider: 'team' };
const row = (status: Criterion['status'], provider: Criterion['provider'], criterion = 'Thao tác Xóa agent', needed = 'Ảnh màn hình sau khi bấm Xóa agent tại khách sạn.'): Criterion =>
  ({ criterion, status, evidence: '', needed, provider });

function client(criteria: Criterion[]): { client: OpsClient; calls: number[] } {
  const calls: number[] = [];
  const reply: OpsResponse = {
    stop_reason: 'end_turn', usage: { input_tokens: 100, output_tokens: 50 },
    content: [{ type: 'text', text: JSON.stringify({ criteria, missing_tools: [], summary: 'Đã đối chiếu từng tiêu chí.' }) }],
  };
  return { calls, client: { beta: { messages: { create: async () => { calls.push(1); return reply; } } } } };
}

async function delivered(env: Env): Promise<number> {
  const created = await createRequest(ctxOf(env, PARTNER), FEATURE);
  await act(ctxOf(env, OWNER), created.id, 'approve', {});
  await act(ctxOf(env, AGENT), created.id, 'start', {});
  await act(ctxOf(env, AGENT), created.id, 'deliver', { solution: 'Bộ cài mới có nút Xóa agent.', result: 'Đã cài thử trên máy nhóm.' });
  return created.id;
}

const count = (env: Env, sql: string): number => Number((raw(env).prepare(sql).get() as { n: number }).n);

describe('verdict per criterion', () => {
  it('derives the overall verdict in code', () => {
    expect(overallOf([MET])).toBe('pass');
    expect(overallOf([MET, row('needs_evidence', 'team')])).toBe('missing_evidence');
    expect(overallOf([MET, row('external', 'partner'), row('not_met', 'team')])).toBe('fail');
    expect(overallOf([])).toBe('missing_evidence');
    // The model saying pass does not count.
    expect(toVerdict({ criteria: [row('external', 'partner')], overall: 'pass', missing_tools: [], summary: '' })?.overall).toBe('missing_evidence');
  });

  it('reads first-version outputs: unverifiable becomes needs_evidence for the team', () => {
    const v = toVerdict({ criteria: [{ criterion: 'In phiếu', status: 'unverifiable', evidence: 'Không có ảnh.' }], overall: 'missing_evidence', missing: ['Ảnh phiếu in thử'], missing_tools: [], summary: 's' });
    expect(v?.criteria[0]).toMatchObject({ status: 'needs_evidence', provider: 'team', needed: 'Ảnh phiếu in thử' });
    expect(toVerdict({ criteria: 'x' })).toBeNull();
  });

  it('keeps met rows next to missing ones, with what is needed and from whom', () => {
    const v = toVerdict({ criteria: [MET, row('external', 'partner'), row('needs_evidence', 'owner', 'Dọn máy khách sạn', 'Chủ dự án xác nhận máy đã sạch.')], missing_tools: [], summary: 'Một phần đạt.' })!;
    const table = verdictTable(v);
    expect(table).toContain('**Đã đạt (1)**');
    expect(table).toContain('Tệp bo-cai-2.1.zip đính kèm');
    expect(table).toContain('**Còn thiếu (2)**');
    expect(table).toContain('| 1 | Thao tác Xóa agent | Cần kiểm tra tại chỗ | Ảnh màn hình sau khi bấm Xóa agent tại khách sạn. | Người gửi |');
    expect(table).toContain('| Chủ dự án |');
    expect(table).toContain('**Kết luận:** Thiếu bằng chứng.');
  });

  it('routes by who can provide the missing evidence', () => {
    const v = (criteria: Criterion[]) => toVerdict({ criteria, missing_tools: [], summary: '' })!;
    expect(routeOf(v([MET]))).toBe('pass');
    expect(routeOf(v([MET, row('needs_evidence', 'team'), row('external', 'partner')]))).toBe('team');
    expect(routeOf(v([MET, row('not_met', 'partner')]))).toBe('team');
    expect(routeOf(v([MET, row('external', 'owner'), row('external', 'partner')]))).toBe('owner');
    expect(routeOf(v([MET, row('external', 'partner')]))).toBe('partner');
    expect(partnerAsk(v([MET, row('external', 'partner')]))).toContain('Thao tác Xóa agent: Ảnh màn hình sau khi bấm Xóa agent');
  });
});

describe('acceptance routing', () => {
  it('team items go back to the team with only the missing lines', async () => {
    const env = loopEnv();
    const id = await delivered(env);
    const { client: c } = client([MET, row('needs_evidence', 'team', 'Nhật ký gỡ cài', 'Nhật ký gỡ cài đặt từ máy thử.')]);
    expect(await runAcceptCheck(env, Date.now(), c)).toMatchObject({ state: 'missing_evidence', action: 'sent_back' });
    const detail = await getRequest(ctxOf(env, OWNER), id);
    expect(detail.status).toBe('in_progress');
    const note = detail.comments.find((x) => x.body.includes('Gửi lại nhóm làm'))?.body ?? '';
    expect(note).toContain('Nhật ký gỡ cài đặt từ máy thử.');
    expect(note).not.toContain('Có bộ cài mới');
  });

  it('partner-only items stay delivered, ask the requester and keep the full waiting time', async () => {
    const env = loopEnv();
    const id = await delivered(env);
    const { client: c } = client([MET, row('external', 'partner')]);
    expect(await runAcceptCheck(env, Date.now(), c)).toMatchObject({ action: 'partner_confirm' });
    const detail = await getRequest(ctxOf(env, OWNER), id);
    expect(detail.status).toBe('delivered');
    const comment = detail.comments.find((c2) => c2.body.includes('AI kiểm tra nghiệm thu'));
    expect(comment?.internal).toBe(false);
    expect(comment?.body).toContain('Nhờ anh/chị kiểm tra');
    expect(comment?.body).toContain('Ảnh màn hình sau khi bấm Xóa agent');
    expect(detail.events.some((e) => e.kind === 'ai_accept_partner_confirm')).toBe(true);
    expect(detail.events.some((e) => e.kind === 'ai_accept_pass')).toBe(false);
    const now = Date.now();
    await runAutoAccept(env, now);
    expect(await runAutoAccept(env, now + 25 * HOUR)).toMatchObject({ accepted: 0 });
  });

  it('owner items keep the delivery and wait for the owner', async () => {
    const env = loopEnv();
    const id = await delivered(env);
    const { client: c } = client([MET, row('external', 'owner', 'Dọn máy khách sạn', 'Chủ dự án xác nhận máy đã sạch.'), row('external', 'partner')]);
    expect(await runAcceptCheck(env, Date.now(), c)).toMatchObject({ action: 'owner_hold' });
    const detail = await getRequest(ctxOf(env, OWNER), id);
    expect(detail.status).toBe('delivered');
    expect(detail.waiting_on).toBe('owner');
    expect(detail.waiting_note).toContain('Chủ dự án xác nhận máy đã sạch.');
    // The owner can still accept it directly.
    await act(ctxOf(env, OWNER), id, 'accept', {});
    expect((await getRequest(ctxOf(env, OWNER), id)).status).toBe('accepted');
  });
});

describe('owner re-run', () => {
  it('is owner only and needs a delivered request unless dry', async () => {
    const env = loopEnv();
    const id = await delivered(env);
    const { client: c } = client([MET]);
    await expect(recheckAcceptance(ctxOf(env, PARTNER), id, {}, c)).rejects.toMatchObject({ status: 403 });
    await expect(recheckAcceptance(ctxOf(env, AGENT), id, {}, c)).rejects.toMatchObject({ status: 403 });
    await setSetting(env, 'ai_owner_mode_until', new Date(Date.now() + 3600_000).toISOString(), new Date().toISOString());
    expect(await recheckAcceptance(ctxOf(env, AGENT), id, { force: true }, c)).toMatchObject({ state: 'pass' });
    await act(ctxOf(env, PARTNER), id, 'reopen', { note: 'Chưa thấy nút Xóa agent trên máy khách sạn.' });
    await expect(recheckAcceptance(ctxOf(env, OWNER), id, {}, c)).rejects.toMatchObject({ status: 409 });
    await expect(recheckAcceptance(ctxOf(env, OWNER), 9999, { dry: true }, c)).rejects.toMatchObject({ status: 404 });
  });

  it('re-checks a delivery that was already checked', async () => {
    const env = loopEnv();
    const id = await delivered(env);
    const first = client([MET, row('external', 'partner')]);
    expect(await runAcceptCheck(env, Date.now(), first.client)).toMatchObject({ action: 'partner_confirm' });
    expect(await runAcceptCheck(env, Date.now(), first.client)).toMatchObject({ skipped: 'idle' });
    const second = client([MET]);
    expect(await recheckAcceptance(ctxOf(env, OWNER), id, { force: true }, second.client)).toMatchObject({ state: 'pass', action: 'pass_noted' });
    expect(count(env, `SELECT COUNT(*) AS n FROM accept_checks WHERE request_id = ${id}`)).toBe(2);
  });

  it('a dry run posts an internal table and changes nothing else', async () => {
    const env = loopEnv();
    const id = await delivered(env);
    await act(ctxOf(env, PARTNER), id, 'reopen', { note: 'Chưa thấy nút Xóa agent trên máy khách sạn.' });
    const before = await getRequest(ctxOf(env, OWNER), id);
    const { client: c } = client([MET, row('external', 'partner')]);
    const result = await recheckAcceptance(ctxOf(env, OWNER), id, { dry: true }, c);
    expect(result).toMatchObject({ action: 'dry_run', state: 'missing_evidence' });
    expect(result.table).toContain('**Đã đạt (1)**');
    const after = await getRequest(ctxOf(env, OWNER), id);
    expect(after.status).toBe(before.status);
    expect(after.waiting_on).toBe(before.waiting_on);
    expect(after.attachments).toHaveLength(before.attachments.length);
    expect(count(env, 'SELECT COUNT(*) AS n FROM accept_checks')).toBe(0);
    const added = after.comments.filter((x) => !before.comments.some((b) => b.id === x.id));
    expect(added).toHaveLength(1);
    expect(added[0]!.internal).toBe(true);
    expect(added[0]!.body).toContain('Chạy thử');
    expect((await getRequest(ctxOf(env, PARTNER), id)).comments.some((x) => x.body.includes('Chạy thử'))).toBe(false);
  });
});

describe('scorecard', () => {
  it('counts each passed check once as an AI acceptance', async () => {
    const env = testEnv();
    const a = (await createRequest(ctxOf(env, PARTNER), FEATURE)).id;
    const b = (await createRequest(ctxOf(env, PARTNER), FEATURE)).id;
    const now = Date.parse('2026-11-16T02:00:00Z');
    const t = (h: number) => new Date(now - h * HOUR).toISOString();
    raw(env).exec(`INSERT INTO accept_checks (request_id, delivered_at, state, created_at) VALUES (${a}, 'd', 'pass', '${t(10)}'), (${b}, 'd', 'pass', '${t(10)}')`);
    // a: the AI accepted at once; b: the partner accepted after the pass. Both are the AI's one step.
    raw(env).exec(`INSERT INTO events (request_id, actor, actor_kind, kind, created_at) VALUES (${a}, 'Trợ lý AI (nghiệm thu)', 'owner', 'action:accept', '${t(9)}'),
      (${b}, 'An (Acme)', 'partner', 'action:accept', '${t(5)}')`);
    const card = await computeScorecard(env, now, '2026-11-16');
    expect(card.ai.ai_accepted).toBe(2);
    expect(card.human.accepted).toBe(0);
  });
});

describe('acceptance check model routing (ADR 0064)', () => {
  it('reads a routine delivery on the cheap model, and a hard request on the cheap one first, then the strong one (ADR 0068)', async () => {
    const seen: string[] = [];
    const reply: OpsResponse = {
      stop_reason: 'end_turn', usage: { input_tokens: 100, output_tokens: 50 },
      content: [{ type: 'text', text: JSON.stringify({ criteria: [MET], missing_tools: [], summary: 'Đã đối chiếu.' }) }],
    };
    const c: OpsClient = { beta: { messages: { create: async (params) => { seen.push(String(params.model)); return reply; } } } };
    const env = loopEnv();
    const routine = await delivered(env);
    await runAcceptCheck(env, Date.now(), c, { requestId: routine, dry: true });
    const hard = await delivered(env);
    raw(env).exec(`UPDATE requests SET priority = 'urgent' WHERE id = ${hard}`);
    await runAcceptCheck(env, Date.now(), c, { requestId: hard, dry: true });
    expect(seen).toEqual(['claude-haiku-5-5', 'claude-haiku-5-5', 'claude-sonnet-5-5']);
  });
});
