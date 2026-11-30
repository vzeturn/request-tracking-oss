import { describe, expect, it, vi } from 'vitest';
import type { OpsClient, OpsResponse } from '../src/ai/opsAgent';
import type { Env } from '../src/env';
import type { HubCodeMerged } from '../src/services/hubCodeFull';
import { hubCodeHold, runHubCode } from '../src/services/hubCode';
import { fakeClient, raw } from './acceptKit';
import { FULL, docsRequest, fakeRelay, fakeRunner, job, notes, request, runnerEnv, step, tuningOf } from './hubCodeKit';

// RT-1621 (ADR 0165): the full code job's budget setting, its re-ask and retry, jobs per run bounded by the runner, and
// multi-round plans: one slice per job round, each its own PR and merge, a stop after two failures or a policy stop.

const CODE = { 'src/app.ts': 'export const total = (a: number) => a;\n', 'test/app.test.ts': 'x\n' };
const READ = step({ action: 'read', paths: ['src/app.ts'] });
const EDIT = step({ action: 'edit', edits: [{ path: 'src/app.ts', old: 'a;', new: 'a + 1;' }] });
const TEST = step({ action: 'run', cmd: 'pnpm vitest run test/app.test.ts' });
const FINISH = step({ action: 'finish', summary: 'fix total' });
const WORK = [READ, EDIT, TEST, FINISH];
const PLAN = step({ action: 'plan', slices: [
  { goal: 'Thêm hàm tính tổng mới', files: ['./src/app.ts'], test: 'pnpm vitest run test/app.test.ts' },
  { goal: 'Dùng hàm mới ở màn hình', files: ['src/app.ts'], test: 'pnpm vitest run test/app.test.ts' },
] });
const NOT_JSON: OpsResponse = { stop_reason: 'end_turn', usage: { input_tokens: 100, output_tokens: 10 }, content: [{ type: 'text', text: 'Tôi sẽ đọc tệp trước.' }] };
const noWait = { sleep: async () => {} };
const setting = (env: Env, key: string, value: string) => raw(env).prepare('INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)').run(key, value, '2026-11-29T00:00:00Z');
const plan = (env: Env, id: number) => raw(env).prepare('SELECT next_slice, attempts, state, reason FROM hub_code_plans WHERE request_id = ?').get(id) as
  { next_slice: number; attempts: number; state: string; reason: string } | undefined;
const quiet = () => { vi.spyOn(console, 'warn').mockImplementation(() => {}); vi.spyOn(console, 'error').mockImplementation(() => {}); };

describe('hub full code job (RT-1621)', () => {
  it('takes its steps from hub_code_budget', async () => {
    const env = runnerEnv();
    const id = await docsRequest(env, 'medium');
    setting(env, 'hub_code_budget', '{"steps":4}');
    const { client, calls } = fakeClient([READ]);
    expect(await runHubCode(env, Date.now(), tuningOf(FULL), { client, runner: fakeRunner(CODE).runner, relay: fakeRelay().relay })).toEqual(['handed_off']);
    expect(calls).toHaveLength(4);
    expect(job(env, id)).toMatchObject({ state: 'handed_off', reason: 'hết 4 lượt mà chưa xong' });
  });

  it('asks once more with a nudge after an answer without JSON; two in a row fail the job, which a later tick retries (ADR 0173)', async () => {
    const env = runnerEnv();
    await docsRequest(env, 'medium');
    const relay = fakeRelay();
    const { client, calls } = fakeClient([NOT_JSON, ...WORK]);
    expect(await runHubCode(env, Date.now(), tuningOf(FULL), { client, runner: fakeRunner(CODE).runner, relay: relay.relay })).toEqual(['done']);
    expect(JSON.stringify(calls[1]!.messages)).toContain('Lưu ý: lượt trước không có bước đọc được (stop: end_turn)');
    expect(JSON.stringify(calls[2]!.messages)).not.toContain('Lưu ý: lượt trước');
    expect(relay.merges).toEqual([7]);

    const env2 = runnerEnv();
    const id2 = await docsRequest(env2, 'medium');
    const bad = fakeClient([NOT_JSON]);
    expect(await runHubCode(env2, Date.now(), tuningOf(FULL), { client: bad.client, runner: fakeRunner(CODE).runner, relay: fakeRelay().relay })).toEqual(['failed']);
    expect(bad.calls).toHaveLength(2);
    expect(job(env2, id2)?.reason).toContain('không trả bước đọc được');
    quiet();
    const again = fakeRelay();
    expect(await runHubCode(env2, Date.now(), tuningOf(FULL), { client: fakeClient(WORK).client, runner: fakeRunner(CODE).runner, relay: again.relay })).toEqual(['done']);
    expect(again.merges).toEqual([7]);
    vi.restoreAllMocks();
  });

  it('retries a lost model call and a lost runner call, then finishes', async () => {
    quiet();
    const env = runnerEnv();
    await docsRequest(env, 'medium');
    const inner = fakeClient(WORK);
    let modelFails = 1;
    const client: OpsClient = { beta: { messages: { create: async (params) => {
      if (modelFails-- > 0) throw new Error('Network connection lost.');
      return inner.client.beta.messages.create(params);
    } } } };
    const runner = fakeRunner(CODE);
    const run = runner.runner.run;
    let runnerFails = 2;
    runner.runner.run = async (...args) => { if (runnerFails-- > 0) throw new Error('runner /run: 502 bad gateway'); return run(...args); };
    const relay = fakeRelay();
    expect(await runHubCode(env, Date.now(), tuningOf(FULL), { client, runner: runner.runner, relay: relay.relay, retry: noWait })).toEqual(['done']);
    expect(relay.merges).toEqual([7]);
    vi.restoreAllMocks();
  });

  it('starts up to hub_code_jobs_per_run jobs side by side, never more than the runner has free', async () => {
    const env = runnerEnv();
    // Three projects: a tick starts one job per project (RT-1621 review, F8).
    const ids = [await docsRequest(env, 'medium'), await docsRequest(env, 'medium', 'acme-two'), await docsRequest(env, 'medium', 'acme-three')];
    const three = tuningOf({ ...FULL, hub_code_projects: ['pad-order', 'acme-two', 'acme-three'] });
    const handoff = () => fakeClient([step({ action: 'handoff', reason: 'cần phiên' })]).client;
    const busy = fakeRunner(CODE);
    busy.runner.capacity = async () => ({ max: 4, busy: 3 });
    expect(await runHubCode(env, Date.now(), three, { client: handoff(), runner: busy.runner, relay: fakeRelay().relay })).toEqual(['handed_off']);
    busy.runner.capacity = async () => ({ max: 4, busy: 4 });
    expect(await runHubCode(env, Date.now(), three, { client: handoff(), runner: busy.runner, relay: fakeRelay().relay })).toEqual([]);
    setting(env, 'hub_code_jobs_per_run', '8');
    busy.runner.capacity = async () => ({ max: 4, busy: 0 });
    expect(await runHubCode(env, Date.now(), three, { client: handoff(), runner: busy.runner, relay: fakeRelay().relay })).toEqual(['handed_off', 'handed_off']);
    expect(ids.map((id) => job(env, id)?.state)).toEqual(['handed_off', 'handed_off', 'handed_off']);
  });

  it('plans a big request, then works one slice per round, each its own PR and merge, and tells slice 2 of each merge', async () => {
    const env = runnerEnv();
    const id = await docsRequest(env, 'medium');
    const code = `rt-${String(id).padStart(4, '0')}`;
    const merged: HubCodeMerged[] = [];
    const onMerged = async (_env: Env, e: HubCodeMerged) => { merged.push(e); };

    const first = fakeClient([PLAN]);
    expect(await runHubCode(env, Date.now(), tuningOf(FULL), { client: first.client, runner: fakeRunner(CODE).runner, relay: fakeRelay().relay, onMerged })).toEqual(['done']);
    expect(job(env, id)).toMatchObject({ state: 'done', reason: 'plan 2 slices' });
    expect(plan(env, id)).toMatchObject({ next_slice: 0, attempts: 0, state: 'active' });
    expect(notes(env, id).join('\n')).toContain('1. Thêm hàm tính tổng mới');
    expect(request(env, id)).toMatchObject({ status: 'approved', claimed_by: '' });
    expect(await hubCodeHold(env, id, Date.now() + 86_400_000, tuningOf(FULL))).toContain('kế hoạch nhiều phần');

    const relay1 = fakeRelay();
    const second = fakeClient(WORK);
    expect(await runHubCode(env, Date.now(), tuningOf(FULL), { client: second.client, runner: fakeRunner(CODE).runner, relay: relay1.relay, onMerged })).toEqual(['done']);
    expect(JSON.stringify(second.calls[0]!.messages)).toContain('Job này CHỈ làm phần 1/2');
    expect(relay1.pushes[0]).toMatchObject({ branch: `cloud/${code}-hub-s1` });
    expect(relay1.prs[0]!.title).toContain('1/2)');
    expect(job(env, id)).toMatchObject({ state: 'done', reason: 'PR 7 merged (slice 1/2)' });
    expect(plan(env, id)).toMatchObject({ next_slice: 1, state: 'active' });

    const relay2 = fakeRelay();
    expect(await runHubCode(env, Date.now(), tuningOf(FULL), { client: fakeClient(WORK).client, runner: fakeRunner(CODE).runner, relay: relay2.relay, onMerged })).toEqual(['done']);
    expect(relay2.pushes[0]).toMatchObject({ branch: `cloud/${code}-hub-s2` });
    expect(plan(env, id)).toMatchObject({ next_slice: 2, state: 'done' });
    expect(merged.map((e) => [e.slice, e.final, e.mergeSha, e.repo, e.requestId])).toEqual([
      [{ index: 0, total: 2 }, false, 'c'.repeat(40), 'o/r', id],
      [{ index: 1, total: 2 }, true, 'c'.repeat(40), 'o/r', id],
    ]);
    expect(await runHubCode(env, Date.now(), tuningOf(FULL), { client: fakeClient(WORK).client, runner: fakeRunner(CODE).runner, relay: fakeRelay().relay })).toEqual([]);
  });

  it('tries a failed slice once more, then stops the plan; a policy handoff stops it at once', async () => {
    quiet();
    const env = runnerEnv();
    const id = await docsRequest(env, 'medium');
    setting(env, 'hub_code_budget', '{"steps":4}');
    await runHubCode(env, Date.now(), tuningOf(FULL), { client: fakeClient([PLAN]).client, runner: fakeRunner(CODE).runner, relay: fakeRelay().relay });
    const stuck = () => ({ client: fakeClient([READ]).client, runner: fakeRunner(CODE).runner, relay: fakeRelay().relay });
    expect(await runHubCode(env, Date.now(), tuningOf(FULL), stuck())).toEqual(['handed_off']);
    expect(plan(env, id)).toMatchObject({ next_slice: 0, attempts: 1, state: 'active' });
    expect(notes(env, id).join('\n')).toContain('thử lại phần này');
    expect(await runHubCode(env, Date.now(), tuningOf(FULL), stuck())).toEqual(['handed_off']);
    expect(plan(env, id)).toMatchObject({ attempts: 2, state: 'handed_off' });
    expect(notes(env, id).join('\n')).toContain('Hub dừng kế hoạch nhiều phần ở phần 1/2');
    expect(await runHubCode(env, Date.now(), tuningOf(FULL), stuck())).toEqual([]);

    const env2 = runnerEnv();
    const id2 = await docsRequest(env2, 'medium');
    await runHubCode(env2, Date.now(), tuningOf(FULL), { client: fakeClient([PLAN]).client, runner: fakeRunner(CODE).runner, relay: fakeRelay().relay });
    const money = fakeClient([step({ action: 'handoff', reason: 'phần này đụng tiền' })]);
    expect(await runHubCode(env2, Date.now(), tuningOf(FULL), { client: money.client, runner: fakeRunner(CODE).runner, relay: fakeRelay().relay })).toEqual(['handed_off']);
    expect(plan(env2, id2)).toMatchObject({ attempts: 1, state: 'handed_off', reason: 'phần này đụng tiền — còn thiếu: docs/spec.md không có trong kho' });
    vi.restoreAllMocks();
  });

  it('refuses a new plan inside a slice job', async () => {
    const env = runnerEnv();
    const id = await docsRequest(env, 'medium');
    await runHubCode(env, Date.now(), tuningOf(FULL), { client: fakeClient([PLAN]).client, runner: fakeRunner(CODE).runner, relay: fakeRelay().relay });
    const again = fakeClient([PLAN, ...WORK]);
    expect(await runHubCode(env, Date.now(), tuningOf(FULL), { client: again.client, runner: fakeRunner(CODE).runner, relay: fakeRelay().relay })).toEqual(['done']);
    expect(JSON.stringify(again.calls[1]!.messages)).toContain('Từ chối plan: job này làm một phần');
    expect(plan(env, id)).toMatchObject({ next_slice: 1, state: 'active' });
  });
});
