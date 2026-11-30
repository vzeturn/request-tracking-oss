import { describe, expect, it } from 'vitest';
import type { OpsClient, OpsResponse } from '../src/ai/opsAgent';
import type { Env } from '../src/env';
import { computeScorecard, loadScorecard, scoreFrom, scorecardText } from '../src/services/improveScore';
import { createRequest, getRequest } from '../src/services/requests';
import { runSelfImprove } from '../src/services/selfImprove';
import { FEATURE, OWNER, PARTNER, ctxOf, testEnv } from './d1';

type Raw = { exec: (sql: string) => void };
const raw = (env: Env): Raw => (env.DB as unknown as { raw: Raw }).raw;
const MONDAY = Date.parse('2026-11-16T02:00:00Z');
const WEEK = 7 * 86_400_000;
const at = (offsetH: number): string => new Date(MONDAY - offsetH * 3_600_000).toISOString();

describe('scorecard', () => {
  it('computes the AI share and the cost per AI-finished step', () => {
    const card = scoreFrom('2026-11-16', { auto_approved: 3, ops_done: 2, ai_accepted: 1 }, { approved: 1, ops_handed_over: 1, accepted: 1, checks_handed_over: 1 },
      [{ kind: 'triage', usd: 0.3 }, { kind: 'ops', usd: 0.9 }, { kind: 'unknown', usd: 5 }], ['ops']);
    expect(card.ai_share).toBe(0.6);
    expect(card.spend_total).toBe(1.2);
    expect(card.usd_per_ai_step).toBe(0.2);
    expect(card.spend.accept).toBe(0);
    expect(card.cap_hits).toEqual(['ops']);
    const empty = scoreFrom('w', { auto_approved: 0, ops_done: 0, ai_accepted: 0 }, { approved: 0, ops_handed_over: 0, accepted: 0, checks_handed_over: 0 }, [], []);
    expect(empty).toMatchObject({ ai_share: null, usd_per_ai_step: null, spend_total: 0 });
  });

  it('counts the last seven days from events, ops runs, checks and spend', async () => {
    const env = testEnv({ OPS_MONTHLY_USD: '1' });
    const { id } = await createRequest(ctxOf(env, PARTNER), FEATURE);
    const ev = (actor: string, kind: string, h: number) =>
      raw(env).exec(`INSERT INTO events (request_id, actor, actor_kind, kind, created_at) VALUES (${id}, '${actor}', 'owner', '${kind}', '${at(h)}')`);
    ev('Trợ lý AI (duyệt)', 'action:approve', 10);
    ev('Trợ lý AI (duyệt)', 'action:approve', 20);
    ev('Chủ dự án', 'action:approve', 30);
    ev('Hệ thống (tự nghiệm thu)', 'action:accept', 40);
    ev('Đối tác', 'action:accept', 50);
    ev('Trợ lý AI (duyệt)', 'action:approve', 200); // older than 7 days
    raw(env).exec(`INSERT INTO ops_runs (request_id, state, created_at) VALUES (${id}, 'done', '${at(5)}')`);
    raw(env).exec(`INSERT INTO accept_checks (request_id, delivered_at, state, created_at) VALUES (${id}, 'd1', 'missing_evidence', '${at(6)}')`);
    raw(env).exec(`INSERT INTO ai_usage (kind, model, cost_usd, list_cost_usd, cache_read, created_at) VALUES ('ops', 'm', 1.5, 1.5, 0, '${at(3)}'), ('triage', 'm', 0.5, 0.8, 7000, '${at(4)}'), ('triage', 'm', 9, 9, 0, '${at(300)}')`);
    const card = await computeScorecard(env, MONDAY, '2026-11-16');
    expect(card.ai).toEqual({ auto_approved: 2, ops_done: 1, ai_accepted: 1 });
    expect(card.human).toEqual({ approved: 1, ops_handed_over: 0, accepted: 1, checks_handed_over: 1 });
    expect(card.ai_share).toBe(round(4 / 7));
    expect(card.spend).toMatchObject({ ops: 1.5, triage: 0.5 });
    expect(card.usd_per_ai_step).toBe(0.5);
    expect(card.cap_hits).toEqual(['ops']);
    expect(card.triage_cache).toEqual({ readings: 1, hits: 1, read_tokens: 7000, write_tokens: 0, saved_usd: 0.3 });
  });

  it('counts acceptance-check cache readings and reruns that called the AI or kept a verdict', async () => {
    const env = testEnv();
    const { id } = await createRequest(ctxOf(env, PARTNER), FEATURE);
    const check = (key: string, state: string, reused: string, h: number, model = reused === 'NULL' ? 'claude-haiku-5-5' : '') => raw(env).exec(
      `INSERT INTO accept_checks (request_id, delivered_at, state, reused_from, model, created_at) VALUES (${id}, '${key}', '${state}', ${reused}, '${model}', '${at(h)}')`);
    check('d1', 'missing_evidence', 'NULL', 30); // first check: not a rerun
    check('d2', 'missing_evidence', 'NULL', 20); // rerun that called the AI
    check('d3', 'missing_evidence', '1', 10); // rerun that kept the verdict
    check('d4', 'running', 'NULL', 5); // still running: counted nowhere
    check('d5', 'failed', 'NULL', 4, ''); // cleared as stuck before any model answered: counted nowhere
    raw(env).exec(`INSERT INTO ai_usage (kind, model, cost_usd, list_cost_usd, cache_read, cache_write, created_at) VALUES
      ('accept', 'm', 0.1, 0.4, 5000, 100, '${at(3)}'), ('accept', 'm', 0.2, 0.2, 0, 0, '${at(4)}'), ('accept', 'm', 9, 9, 0, 0, '${at(300)}')`);
    const card = await computeScorecard(env, MONDAY, '2026-11-16');
    expect(card.accept_cache).toEqual({ readings: 2, hits: 1, read_tokens: 5000, write_tokens: 100, saved_usd: 0.3 });
    expect(card.accept_reruns).toEqual({ ai: 1, reused: 1 });
    const text = scorecardText(card, null);
    expect(text).toContain('Bộ nhớ đệm nghiệm thu (lần trúng / lần đọc · token đọc lại / ghi · USD tiết kiệm) | 1 / 2 · 5000 / 100 · 0.300 |');
    expect(text).toContain('Nghiệm thu chạy lại (gọi AI / giữ kết luận cũ) | 1 / 1 |');
  });

  it('counts requests the AI accepted in full and the acceptance file reads with their cost (RT-0395)', async () => {
    const env = testEnv();
    const ids = [];
    for (let i = 0; i < 3; i += 1) ids.push((await createRequest(ctxOf(env, PARTNER), FEATURE)).id);
    const [a, b, c] = ids as [number, number, number];
    raw(env).exec(`INSERT INTO accept_checks (request_id, delivered_at, state, file_reads, file_read_usd, created_at) VALUES
      (${a}, 'd1', 'missing_evidence', 3, 0.004, '${at(30)}'), (${a}, 'd2', 'pass', 2, 0.002, '${at(20)}'),
      (${b}, 'd1', 'fail', 1, 0.001, '${at(10)}'), (${c}, 'd0', 'pass', 9, 1, '${at(300)}')`);
    const ev = (id: number, actor: string, h: number) =>
      raw(env).exec(`INSERT INTO events (request_id, actor, actor_kind, kind, created_at) VALUES (${id}, '${actor}', 'owner', 'action:accept', '${at(h)}')`);
    ev(a, 'Đối tác', 15); // after the AI pass: still the same request, counted once
    ev(c, 'Hệ thống (tự nghiệm thu)', 5); // accepted by the rule this week
    ev(b, 'Đối tác', 4); // a person accepted after a failed check: not the AI's
    const card = await computeScorecard(env, MONDAY, '2026-11-16');
    expect(card.ai_fully_accepted).toBe(2);
    expect(card.accept_file_reads).toEqual({ reads: 6, usd: 0.007 });
    const text = scorecardText(card, { ...card, ai_fully_accepted: 1 });
    expect(text).toContain('| Yêu cầu AI nghiệm thu trọn | 2 (tuần trước 1) |');
    expect(text).toContain('| Lượt AI nghiệm thu mở tệp (số lượt, kể cả bị từ chối · USD ước tính, nằm trong chi phí nghiệm thu) | 6 · 0.007 |');
  });

  it('is stored weekly, compared with last week and put in each proposal', async () => {
    const env = testEnv();
    const proposal = {
      project_id: 'pad-order', title: 'Dùng mô hình rẻ hơn cho bước xem trước', priority: 'normal', description: 'Bước xem trước tốn nhiều nhất.',
      business_reason: 'Giảm chi phí.', acceptance_criteria: 'Chi phí xem trước giảm.', owner_provides: '',
    };
    const reply: OpsResponse = { stop_reason: 'end_turn', usage: { input_tokens: 10, output_tokens: 10 }, content: [{ type: 'text', text: JSON.stringify({ proposals: [proposal] }) }] };
    const prompts: string[] = [];
    const client: OpsClient = { beta: { messages: { create: async (p) => {
      prompts.push(String((p as unknown as { messages: Array<{ content: string }> }).messages[0]!.content));
      return reply;
    } } } };
    const first = await runSelfImprove(env, MONDAY, client);
    expect(await loadScorecard(env, '2026-11-16')).toMatchObject({ week: '2026-11-16' });
    expect(prompts[0]).toContain('Chưa có bảng điểm tuần trước');
    expect((await getRequest(ctxOf(env, OWNER), first.filed[0]!)).description).toContain('Bảng điểm tuần 2026-11-16');
    await runSelfImprove(env, MONDAY + WEEK, client);
    expect(await loadScorecard(env, '2026-11-23')).not.toBeNull();
    expect(prompts[1]).toContain('tuần trước');
    expect(prompts[1]).not.toContain('Chưa có bảng điểm tuần trước');
  });

  it('renders the share and the trend', () => {
    const base = scoreFrom('w2', { auto_approved: 1, ops_done: 0, ai_accepted: 0 }, { approved: 1, ops_handed_over: 0, accepted: 0, checks_handed_over: 0 }, [{ kind: 'ops', usd: 1 }], []);
    const prev = { ...base, week: 'w1', ai_share: 0.25, usd_per_ai_step: 2 };
    const text = scorecardText(base, prev);
    expect(text).toContain('50% (tuần trước 25%)');
    expect(text).toContain('1.000 (tuần trước 2.000)');
    expect(text).not.toContain('Bộ nhớ đệm');
    const cached = scorecardText({ ...base, triage_cache: { readings: 4, hits: 3, read_tokens: 60_000, write_tokens: 20_000, saved_usd: 0.17 } }, null);
    expect(cached).toContain('| Bộ nhớ đệm xem trước (lần trúng / lần đọc · token đọc lại / ghi · USD tiết kiệm) | 3 / 4 · 60000 / 20000 · 0.170 |');
  });
});

function round(n: number): number {
  return Math.round(n * 10_000) / 10_000;
}
