import { describe, expect, it, vi } from 'vitest';
import type { OpsClient, OpsResponse } from '../src/ai/opsAgent';
import type { Env } from '../src/env';
import { hubCodeHold, runHubCode } from '../src/services/hubCode';
import { fakeClient, raw } from './acceptKit';
import { FULL, docsRequest, fakeRelay, fakeRunner, job, notes, request, runnerEnv, step, tuningOf } from './hubCodeKit';

// RT-1621 (ADR 0165): a full code job outlives the Worker's ~15 minute cron wall. At the end of a tick it saves its loop
// (hub_code_loops) and keeps its runner workspace; the next tick continues it. Budget minutes and spend are summed over
// ticks; a loop no tick took in time ends as failed; a request that changed while its job waited is given back.

const CODE = { 'src/app.ts': 'export const total = (a: number) => a;\n', 'test/app.test.ts': 'x\n', 'docs/guide.md': 'teh hub\n' };
const READ = step({ action: 'read', paths: ['src/app.ts'] });
const EDIT = step({ action: 'edit', edits: [{ path: 'src/app.ts', old: 'a;', new: 'a + 1;' }] });
const TEST = step({ action: 'run', cmd: 'pnpm vitest run test/app.test.ts' });
const FINISH = step({ action: 'finish', summary: 'fix total' });
const MIN = 60_000;
const setting = (env: Env, key: string, value: string) => raw(env).prepare('INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)').run(key, value, '2026-11-29T00:00:00Z');
const loop = (env: Env, id: number) => raw(env).prepare('SELECT state, steps, used_ms, calls, ticks, runner_job FROM hub_code_loops WHERE request_id = ? ORDER BY run_id DESC LIMIT 1').get(id) as
  { state: string; steps: number; used_ms: number; calls: number; ticks: number; runner_job: string } | undefined;

/** A fake clock that each model call moves on by one minute. */
function timed(responses: OpsResponse[], start: number) {
  const inner = fakeClient(responses);
  const clock = { t: start };
  const client: OpsClient = { beta: { messages: { create: async (params) => { clock.t += MIN; return inner.client.beta.messages.create(params); } } } };
  return { client, calls: inner.calls, clock, now: () => clock.t };
}

describe('hub full code job across cron ticks (RT-1621)', () => {
  it('starts nothing when the tick is almost over', async () => {
    const env = runnerEnv();
    const id = await docsRequest(env, 'medium');
    const { client, calls } = fakeClient([READ, EDIT, TEST, FINISH]);
    const t0 = Date.now();
    expect(await runHubCode(env, t0, tuningOf(FULL), { client, runner: fakeRunner(CODE).runner, relay: fakeRelay().relay, deadline: t0 + 2 * MIN })).toEqual([]);
    expect(calls).toHaveLength(0);
    expect(job(env, id)).toBeUndefined();
  });

  it('pauses before the wall, keeps the runner workspace, and finishes in the next tick', async () => {
    const env = runnerEnv();
    const id = await docsRequest(env, 'medium');
    const t0 = Date.now();
    const m = timed([READ, EDIT, TEST, FINISH], t0);
    const runner = fakeRunner(CODE);
    const relay = fakeRelay();
    const deps = { client: m.client, runner: runner.runner, relay: relay.relay, clock: m.now };

    expect(await runHubCode(env, t0, tuningOf(FULL), { ...deps, deadline: t0 + 4 * MIN })).toEqual(['paused']);
    expect(m.calls).toHaveLength(3);
    expect(job(env, id)).toMatchObject({ state: 'running', reason: 'paused at step 3', calls: 3 });
    expect(loop(env, id)).toMatchObject({ state: 'paused', steps: 3, used_ms: 3 * MIN, calls: 3, ticks: 1 });
    expect(runner.log.filter((l) => l.startsWith('close'))).toEqual([]);
    expect(request(env, id)).toMatchObject({ status: 'approved', claimed_by: 'hub-ops' });
    expect(await hubCodeHold(env, id, t0 + 86_400_000, tuningOf(FULL))).toContain('làm dở');

    const t1 = t0 + 5 * MIN;
    m.clock.t = t1;
    expect(await runHubCode(env, t1, tuningOf(FULL), { ...deps, deadline: t1 + 14 * MIN })).toEqual(['done']);
    expect(m.calls).toHaveLength(4);
    const resumedPrompt = JSON.stringify(m.calls[3]!.messages);
    expect(resumedPrompt).toContain('Lượt 1: read');
    expect(resumedPrompt).toContain('Lượt 3: run');
    expect(relay.merges).toEqual([7]);
    expect(runner.log.filter((l) => l.startsWith('open'))).toHaveLength(1);
    expect(runner.log.filter((l) => l.startsWith('close'))).toEqual([`close ${loop(env, id)!.runner_job}`]);
    expect(loop(env, id)).toMatchObject({ state: 'closed', ticks: 2 });
    expect(job(env, id)).toMatchObject({ state: 'done', reason: 'PR 7 merged', calls: 4 });
    expect(request(env, id)).toMatchObject({ claimed_by: '' });
    expect(await runHubCode(env, t1 + MIN, tuningOf(FULL), { ...deps, deadline: t1 + 15 * MIN })).toEqual([]);
  });

  it('counts the minutes of every tick against hub_code_budget', async () => {
    const env = runnerEnv();
    const id = await docsRequest(env, 'medium');
    setting(env, 'hub_code_budget', '{"minutes":4}');
    const t0 = Date.now();
    const m = timed([READ, EDIT, TEST, READ], t0);
    const deps = { client: m.client, runner: fakeRunner(CODE).runner, relay: fakeRelay().relay, clock: m.now };
    expect(await runHubCode(env, t0, tuningOf(FULL), { ...deps, deadline: t0 + 4 * MIN })).toEqual(['paused']);
    const t1 = t0 + 5 * MIN;
    m.clock.t = t1;
    expect(await runHubCode(env, t1, tuningOf(FULL), { ...deps, deadline: t1 + 14 * MIN })).toEqual(['handed_off']);
    expect(m.calls).toHaveLength(4);
    expect(job(env, id)).toMatchObject({ state: 'handed_off', reason: 'quá thời gian một lượt (4 phút)' });
    expect(loop(env, id)).toMatchObject({ state: 'closed' });
  });

  it('ends a paused loop no tick took in time as failed, and closes its workspace', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const env = runnerEnv();
    const id = await docsRequest(env, 'medium');
    const t0 = Date.now();
    const m = timed([READ, EDIT, TEST, FINISH], t0);
    const runner = fakeRunner(CODE);
    const deps = { client: m.client, runner: runner.runner, relay: fakeRelay().relay, clock: m.now };
    expect(await runHubCode(env, t0, tuningOf(FULL), { ...deps, deadline: t0 + 4 * MIN })).toEqual(['paused']);
    const late = t0 + 40 * MIN;
    m.clock.t = late;
    expect(await runHubCode(env, late, tuningOf(FULL), { ...deps, deadline: late + 14 * MIN })).toEqual([]);
    expect(job(env, id)).toMatchObject({ state: 'failed' });
    expect(job(env, id)!.reason).toContain('tạm dừng quá lâu');
    expect(loop(env, id)).toMatchObject({ state: 'closed' });
    expect(runner.log.filter((l) => l.startsWith('close'))).toHaveLength(1);
    expect(request(env, id)).toMatchObject({ claimed_by: '' });
    expect(notes(env, id).join('\n')).toContain('tạm dừng quá lâu');
    vi.restoreAllMocks();
  });

  it('gives a paused attempt back when the request changed while it waited', async () => {
    const env = runnerEnv();
    const id = await docsRequest(env, 'medium');
    const t0 = Date.now();
    const m = timed([READ, EDIT, TEST, FINISH], t0);
    const runner = fakeRunner(CODE);
    const deps = { client: m.client, runner: runner.runner, relay: fakeRelay().relay, clock: m.now };
    expect(await runHubCode(env, t0, tuningOf(FULL), { ...deps, deadline: t0 + 4 * MIN })).toEqual(['paused']);
    raw(env).prepare('UPDATE requests SET owner_hold = 1 WHERE id = ?').run(id);
    const t1 = t0 + 5 * MIN;
    m.clock.t = t1;
    expect(await runHubCode(env, t1, tuningOf(FULL), { ...deps, deadline: t1 + 14 * MIN })).toEqual(['skipped']);
    expect(m.calls).toHaveLength(3);
    expect(job(env, id)).toBeUndefined();
    expect(loop(env, id)).toBeUndefined();
    expect(runner.log.filter((l) => l.startsWith('close'))).toHaveLength(1);
    expect(request(env, id)).toMatchObject({ claimed_by: '' });
  });

  it('merges a docs-only slice that passed git diff --check, and moves the plan on', async () => {
    const env = runnerEnv();
    const id = await docsRequest(env, 'medium');
    const plan = step({ action: 'plan', slices: [
      { goal: 'Sửa chính tả hướng dẫn', files: ['docs/guide.md'], test: 'git diff --check' },
      { goal: 'Sửa tổng', files: ['src/app.ts'], test: 'pnpm vitest run test/app.test.ts' },
    ] });
    await runHubCode(env, Date.now(), tuningOf(FULL), { client: fakeClient([plan]).client, runner: fakeRunner(CODE).runner, relay: fakeRelay().relay });
    const docs = [
      step({ action: 'read', paths: ['docs/guide.md'] }),
      step({ action: 'edit', edits: [{ path: 'docs/guide.md', old: 'teh hub', new: 'the hub' }] }),
      step({ action: 'run', cmd: 'git diff --check' }),
      step({ action: 'finish', summary: 'fix typo in guide' }),
    ];
    const relay = fakeRelay();
    expect(await runHubCode(env, Date.now(), tuningOf(FULL), { client: fakeClient(docs).client, runner: fakeRunner(CODE).runner, relay: relay.relay })).toEqual(['done']);
    expect(relay.merges).toEqual([7]);
    expect(relay.prs[0]!.title).toMatch(/^docs: /);
    expect(job(env, id)).toMatchObject({ state: 'done', reason: 'PR 7 merged (slice 1/2)' });
    expect(raw(env).prepare('SELECT next_slice, state FROM hub_code_plans WHERE request_id = ?').get(id)).toMatchObject({ next_slice: 1, state: 'active' });
  });
});
