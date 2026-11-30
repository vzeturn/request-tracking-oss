import { describe, expect, it, vi } from 'vitest';
import { systemFor } from '../src/ai/codeLoop';
import type { Env } from '../src/env';
import { runHubCode } from '../src/services/hubCode';
import { MAX_CHECKS, checksBlock, cleanChecks, handoffReason, handoffRefusal, openChecks, planHint } from '../src/services/hubCodeHandoff';
import { parseLoop } from '../src/services/hubCodeLoops';
import { RISKY_RULES_VI } from '../src/services/hubCodeRisky';
import { fakeClient, raw } from './acceptKit';
import { FULL, docsRequest, fakeRelay, fakeRunner, job, notes, runnerEnv, step, tuningOf } from './hubCodeKit';

// RT-1621 (ADR 0173): a hand-back names what is missing; documented-but-unverified behaviour is built and passed on as
// open checks; a sized-up request starts with a plan hint; a hand-back the router re-read for a hub lane is not final.

const CODE = { 'src/app.ts': 'export const total = (a: number) => a;\n', 'test/app.test.ts': 'x\n' };
const WORK = [
  step({ action: 'read', paths: ['src/app.ts'] }),
  step({ action: 'edit', edits: [{ path: 'src/app.ts', old: 'a;', new: 'a + 1;' }] }),
  step({ action: 'run', cmd: 'pnpm vitest run test/app.test.ts' }),
];
const FINISH = step({ action: 'finish', summary: 'fix total' });
const VAGUE = step({ action: 'handoff', reason: 'việc này đụng tiền và lớn', missing: '' });
const run = async (env: Env, responses: Parameters<typeof fakeClient>[0]) => {
  const relay = fakeRelay();
  const { client, calls } = fakeClient(responses);
  const states = await runHubCode(env, Date.now(), tuningOf(FULL), { client, runner: fakeRunner(CODE).runner, relay: relay.relay });
  return { states, calls, relay };
};
const reading = (env: Env, id: number, lane: string, at: string, extra = '') =>
  raw(env).exec(`INSERT INTO model_router_triage (request_id, state, task_class, risky, risk_hits, lane, est_hours, slices, created_at)
    VALUES (${id}, 'ok', 'feature', 0, '[]', '${lane}', ${extra || '1, 1'}, '${at}')`);

describe('hand-back rules (pure)', () => {
  it('refuses a hand-back without missing once, never a second time or one that names it', () => {
    expect(handoffRefusal({ missing: '' }, 0)).toMatch(/^Từ chối handoff: chưa ghi missing\./);
    expect(handoffRefusal({ missing: ' - ' }, 0)).not.toBe('');
    expect(handoffRefusal({ missing: '' }, 1)).toBe('');
    expect(handoffRefusal({ missing: 'docs/GAPS.md' }, 0)).toBe('');
  });

  it('keeps the reason with what is missing, or says that nothing was named', () => {
    expect(handoffReason({ reason: 'thiếu tài liệu\n tham chiếu', missing: 'docs/GAPS.md' })).toBe('thiếu tài liệu tham chiếu — còn thiếu: docs/GAPS.md');
    expect(handoffReason({ reason: 'đụng tiền', missing: '' })).toBe('đụng tiền — không nêu được thứ còn thiếu');
    expect(handoffReason({ reason: '', missing: '' })).toContain('cần phiên dự án');
  });

  it('cleans the open checks: one line each, no bullets, blanks or repeats, capped', () => {
    expect(cleanChecks([' - In thử\n trên máy in bếp ', '2. In thử trên máy in bếp', '', 'Quét mã ở quầy'])).toEqual(['In thử trên máy in bếp', 'Quét mã ở quầy']);
    expect(cleanChecks(Array.from({ length: 20 }, (_, i) => `mục ${i}`))).toHaveLength(MAX_CHECKS);
    expect(cleanChecks(undefined)).toEqual([]);
    expect(checksBlock([])).toBe('');
    expect(checksBlock(['In thử'])).toBe('Hub làm theo hành vi đã ghi trong tài liệu; cần người có cửa hàng hoặc thiết bị thật xác nhận:\n- In thử');
  });

  it('hints a plan only for a hub_plan reading', () => {
    expect(planHint('hub_plan', 9, 5)).toContain('(khoảng 9 giờ, 5 phần)');
    expect(planHint('hub_plan', null, null)).toMatch(/^Bộ định tuyến ước lượng việc này lớn hơn một lượt việc:/);
    expect(planHint('hub_code_risky', 9, 5)).toBe('');
    expect(planHint(null, 9, 5)).toBe('');
  });

  it('tells every lane what is not a reason to hand back; the risky lane keeps only session-only risks', () => {
    for (const system of [systemFor(), systemFor(RISKY_RULES_VI)]) {
      for (const part of ['missing', 'checks', 'plan']) expect(system).toContain(part);
      expect(system).toMatch(/cửa hàng thật/);
    }
    expect(systemFor(RISKY_RULES_VI)).toMatch(/xác thực|đăng nhập/);
  });

  it('keeps the plan hint and the refused hand-backs across cron ticks', () => {
    const saved = JSON.stringify({ step: 2, turns: [], hint: 'lập kế hoạch', handoffs: 1 });
    expect(parseLoop(saved, 1)).toMatchObject({ hint: 'lập kế hoạch', handoffs: 1 });
    const plain = parseLoop(JSON.stringify({ step: 2, turns: [], hint: 3, handoffs: 0 }), 1);
    expect('hint' in plain).toBe(false);
    expect('handoffs' in plain).toBe(false);
  });
});

describe('hand-backs in a full job', () => {
  it('refuses a hand-back that names nothing missing, then lets the job go on and finish', async () => {
    const env = runnerEnv();
    const id = await docsRequest(env, 'medium');
    const { states, calls, relay } = await run(env, [VAGUE, ...WORK, FINISH]);
    expect(states).toEqual(['done']);
    expect(JSON.stringify(calls[1]!.messages)).toContain('Từ chối handoff: chưa ghi missing.');
    expect(relay.merges).toEqual([7]);
    expect(job(env, id)?.state).toBe('done');
  });

  it('takes the second hand-back, and one that names what is missing at once', async () => {
    const env = runnerEnv();
    const id = await docsRequest(env, 'medium');
    const twice = await run(env, [VAGUE]);
    expect(twice.states).toEqual(['handed_off']);
    expect(twice.calls).toHaveLength(2);
    expect(job(env, id)?.reason).toBe('việc này đụng tiền và lớn — không nêu được thứ còn thiếu');

    const env2 = runnerEnv();
    const id2 = await docsRequest(env2, 'medium');
    const named = await run(env2, [step({ action: 'handoff', reason: 'thiếu tài liệu tham chiếu', missing: 'docs/design/GAPS.md không có trong kho' })]);
    expect(named.states).toEqual(['handed_off']);
    expect(named.calls).toHaveLength(1);
    expect(job(env2, id2)?.reason).toBe('thiếu tài liệu tham chiếu — còn thiếu: docs/design/GAPS.md không có trong kho');
    expect(notes(env2, id2).join('\n')).toContain('docs/design/GAPS.md không có trong kho');
  });

  it('passes the open checks of a finished job to the pull request, the note and the job row', async () => {
    const env = runnerEnv();
    const id = await docsRequest(env, 'medium');
    const { states, relay } = await run(env, [...WORK, step({ action: 'finish', summary: 'fix total', checks: ['- In thử hoá đơn trên máy in bếp thật', 'In thử hoá đơn trên máy in bếp thật'] })]);
    expect(states).toEqual(['done']);
    expect((relay.prs[0] as { body?: string }).body).toContain('a real store or device must confirm (RT-1621):\n- In thử hoá đơn trên máy in bếp thật');
    expect(raw(env).prepare('SELECT checks FROM hub_code_jobs WHERE request_id = ?').get(id)).toEqual({ checks: '["In thử hoá đơn trên máy in bếp thật"]' });
    expect(notes(env, id).join('\n')).toContain('In thử hoá đơn trên máy in bếp thật');
    expect(await openChecks(env, id)).toEqual(['In thử hoá đơn trên máy in bếp thật']);

    const env2 = runnerEnv();
    const id2 = await docsRequest(env2, 'medium');
    const plain = await run(env2, [...WORK, FINISH]);
    expect((plain.relay.prs[0] as { body?: string }).body).not.toContain('must confirm');
    expect(await openChecks(env2, id2)).toEqual([]);
  });

  it('reads open checks of the current approval round only, and skips an unreadable row with a warning', async () => {
    const env = runnerEnv();
    const id = await docsRequest(env, 'medium');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    raw(env).exec(`INSERT INTO hub_code_jobs (request_id, round_key, repo, state, checks, created_at) VALUES
      (${id}, 'older-round', 'o/r', 'done', '["vòng cũ"]', 'a'),
      (${id}, (SELECT decided_at FROM requests WHERE id = ${id}) || '/s1', 'o/r', 'done', '["phần 1"]', 'b'),
      (${id}, (SELECT decided_at FROM requests WHERE id = ${id}) || '/s2', 'o/r', 'done', 'not json', 'c'),
      (${id}, (SELECT decided_at FROM requests WHERE id = ${id}) || '/s3', 'o/r', 'failed', '["chưa xong"]', 'd')`);
    expect(await openChecks(env, id)).toEqual(['phần 1']);
    expect(warn.mock.calls.map((c) => String(c[0])).join('\n')).toContain('hub_code_checks_unreadable');
    warn.mockRestore();
  });

  it('starts a request the router sized above one job with the plan hint', async () => {
    const env = runnerEnv();
    const id = await docsRequest(env, 'medium');
    reading(env, id, 'hub_plan', '2026-11-28T00:00:00Z', '9, 5');
    const { calls } = await run(env, [step({ action: 'handoff', reason: 'thử' })]);
    expect(JSON.stringify(calls[0]!.messages)).toContain('Bộ định tuyến ước lượng việc này lớn hơn một lượt việc (khoảng 9 giờ, 5 phần)');

    const env2 = runnerEnv();
    const id2 = await docsRequest(env2, 'medium');
    reading(env2, id2, 'hub_code', '2026-11-28T00:00:00Z');
    const plain = await run(env2, [step({ action: 'handoff', reason: 'thử' })]);
    expect(JSON.stringify(plain.calls[0]!.messages)).not.toContain('Bộ định tuyến ước lượng');
  });

  it('a hand-back ends the round until the router reads the request again for a hub lane', async () => {
    const env = runnerEnv();
    const id = await docsRequest(env, 'medium');
    expect((await run(env, [step({ action: 'handoff', reason: 'thử' })])).states).toEqual(['handed_off']);
    expect((await run(env, [...WORK, FINISH])).states).toEqual([]);
    // A reading from before the hand-back, or one for the session lane, changes nothing.
    reading(env, id, 'hub_code', '2000-01-01T00:00:00Z');
    expect((await run(env, [...WORK, FINISH])).states).toEqual([]);
    raw(env).exec(`UPDATE model_router_triage SET lane = 'session', created_at = '2999-01-01T00:00:00Z' WHERE request_id = ${id}`);
    expect((await run(env, [...WORK, FINISH])).states).toEqual([]);
    raw(env).exec(`UPDATE model_router_triage SET lane = 'hub_code' WHERE request_id = ${id}`);
    const again = await run(env, [...WORK, FINISH]);
    expect(again.states).toEqual(['done']);
    expect(again.relay.merges).toEqual([7]);
  });
});
