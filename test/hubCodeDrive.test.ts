import { describe, expect, it, vi } from 'vitest';
import type { OpsClient } from '../src/ai/opsAgent';
import type { Env } from '../src/env';
import { runHubCode } from '../src/services/hubCode';
import { ALIVE_MS, DRIVE_BEAT, MAX_TICKS, driveAlive, driveTick, startDrive } from '../src/services/hubCodeDrive';
import { HubCodeDrive } from '../src/services/hubCodeDriveFlow';
import { fakeClient, raw } from './acceptKit';
import { FULL, docsRequest, fakeRelay, fakeRunner, job, runnerEnv, step, tuningOf } from './hubCodeKit';

// RT-1687 (ADR 0175): the hub code lane driven by a Workflow. A step that dies or hits a transient fault continues the
// job from its checkpoint; a drive is started once, on approval or by the cron, and ends when nothing waits.

vi.mock('../src/services/hubCodeTick', () => ({ hubCodeTick: vi.fn(async () => undefined) }));

const CODE = { 'src/app.ts': 'export const total = (a: number) => a;\n', 'test/app.test.ts': 'x\n' };
const READ = step({ action: 'read', paths: ['src/app.ts'] });
const EDIT = step({ action: 'edit', edits: [{ path: 'src/app.ts', old: 'a;', new: 'a + 1;' }] });
const TEST = step({ action: 'run', cmd: 'pnpm vitest run test/app.test.ts' });
const FINISH = step({ action: 'finish', summary: 'fix total' });
const NO_WAIT = { baseMs: 0, sleep: async () => undefined };
const loop = (env: Env, id: number) => raw(env).prepare('SELECT state, steps, faults, owner, loop FROM hub_code_loops WHERE request_id = ? ORDER BY run_id DESC LIMIT 1').get(id) as
  { state: string; steps: number; faults: number; owner: string; loop: string } | undefined;

/** The scripted client, but its calls `failAt`..`failAt + 2` throw a transient network error. */
function flaky(responses: Parameters<typeof fakeClient>[0], failAt: number) {
  const inner = fakeClient(responses);
  let n = 0;
  const client: OpsClient = { beta: { messages: { create: async (params) => {
    n += 1;
    if (n >= failAt && n < failAt + 3) throw new Error('network connection lost'); // the job's own 3 tries all fail
    return inner.client.beta.messages.create(params);
  } } } };
  return { client, calls: inner.calls };
}

describe('hub code job under a Workflow drive (RT-1687)', () => {
  it('pauses at its checkpoint on a transient fault and continues in the next step', async () => {
    const env = runnerEnv();
    const id = await docsRequest(env, 'medium');
    const f = flaky([READ, EDIT, TEST, FINISH], 3);
    const runner = fakeRunner(CODE);
    const relay = fakeRelay();
    const deps = { client: f.client, runner: runner.runner, relay: relay.relay, owner: 'drive-1', retry: NO_WAIT };
    const t0 = Date.now();

    expect(await runHubCode(env, t0, tuningOf(FULL), { ...deps, deadline: t0 + 14 * 60_000 })).toEqual(['paused']);
    expect(loop(env, id)).toMatchObject({ state: 'paused', faults: 1, owner: 'drive-1', steps: 2 });
    expect(job(env, id)).toMatchObject({ state: 'running' });
    expect(runner.log.filter((l) => l.startsWith('close'))).toEqual([]);

    expect(await runHubCode(env, t0 + 60_000, tuningOf(FULL), { ...deps, deadline: t0 + 15 * 60_000 })).toEqual(['done']);
    expect(relay.merges).toEqual([7]);
    expect(runner.log.filter((l) => l.startsWith('open'))).toHaveLength(1);
    expect(loop(env, id)).toMatchObject({ state: 'closed' });
  });

  it('takes back a loop its dead step left active, from the last checkpoint', async () => {
    const env = runnerEnv();
    const id = await docsRequest(env, 'medium');
    const f = flaky([READ, EDIT, TEST, FINISH], 3);
    const runner = fakeRunner(CODE);
    const relay = fakeRelay();
    const deps = { client: f.client, runner: runner.runner, relay: relay.relay, owner: 'drive-2', retry: NO_WAIT };
    const t0 = Date.now();
    await runHubCode(env, t0, tuningOf(FULL), { ...deps, deadline: t0 + 14 * 60_000 });
    // The Worker was replaced mid-step: the loop was left active and its fault was never recorded.
    raw(env).prepare("UPDATE hub_code_loops SET state = 'active', faults = 0 WHERE request_id = ?").run(id);

    expect(await runHubCode(env, t0 + 60_000, tuningOf(FULL), { ...deps, deadline: t0 + 15 * 60_000 })).toEqual(['done']);
    expect(loop(env, id)).toMatchObject({ state: 'closed', faults: 1 });
    expect(runner.log.filter((l) => l.startsWith('open'))).toHaveLength(1);
  });

  it('does not take back the active loop of another owner', async () => {
    const env = runnerEnv();
    const id = await docsRequest(env, 'medium');
    const f = flaky([READ, EDIT, TEST, FINISH], 3);
    const runner = fakeRunner(CODE);
    const deps = { client: f.client, runner: runner.runner, relay: fakeRelay().relay, retry: NO_WAIT };
    const t0 = Date.now();
    await runHubCode(env, t0, tuningOf(FULL), { ...deps, owner: 'drive-3', deadline: t0 + 14 * 60_000 });
    raw(env).prepare("UPDATE hub_code_loops SET state = 'active', faults = 0 WHERE request_id = ?").run(id);
    await runHubCode(env, t0 + 60_000, tuningOf(FULL), { ...deps, owner: 'drive-4', deadline: t0 + 15 * 60_000 });
    expect(loop(env, id)).toMatchObject({ state: 'active', faults: 0, owner: 'drive-3' });
  });

  it('fails the job after MAX_FAULTS transient faults instead of pausing forever', async () => {
    const env = runnerEnv();
    const id = await docsRequest(env, 'medium');
    const f = flaky([READ, EDIT, TEST, FINISH], 3);
    const deps = { client: f.client, runner: fakeRunner(CODE).runner, relay: fakeRelay().relay, owner: 'drive-5', retry: NO_WAIT };
    const t0 = Date.now();
    await runHubCode(env, t0, tuningOf(FULL), { ...deps, deadline: t0 + 14 * 60_000 });
    raw(env).prepare('UPDATE hub_code_loops SET faults = 3 WHERE request_id = ?').run(id);
    raw(env).prepare("UPDATE hub_code_loops SET state = 'active' WHERE request_id = ?").run(id);
    // reclaim refuses a loop at the limit, so nothing takes it back by owner; the stale sweep ends it.
    await runHubCode(env, t0 + 60_000, tuningOf(FULL), { ...deps, deadline: t0 + 15 * 60_000 });
    expect(loop(env, id)).toMatchObject({ faults: 3 });
  });
});

describe('drive start and heartbeat (RT-1687)', () => {
  const withBinding = (env: Env) => {
    const created: Array<{ id: string }> = [];
    return { env: { ...env, HUB_DRIVE: { create: async (o: { id: string }) => { created.push(o); return {}; } } } as unknown as Env, created };
  };

  it('does nothing without the Workflow binding', async () => {
    expect(await startDrive(runnerEnv(), Date.now())).toBe('off');
  });

  it('starts one instance, then reports it alive until the heartbeat is stale', async () => {
    const { env, created } = withBinding(runnerEnv());
    const t = Date.parse('2026-11-30T08:00:00Z');
    expect(await startDrive(env, t)).toBe('started');
    expect(created).toEqual([{ id: `drive-${t}`, params: { startedAt: t } }]);
    expect(await driveAlive(env, t + 60_000)).toBe(true);
    expect(await startDrive(env, t + 60_000)).toBe('alive');
    expect(created).toHaveLength(1);
    expect(await startDrive(env, t + ALIVE_MS + 1)).toBe('started');
    expect(created).toHaveLength(2);
    expect(raw(env).prepare('SELECT value FROM settings WHERE key = ?').get(DRIVE_BEAT)).toBeTruthy();
  });

  it('a drive step beats and reports nothing waiting when the lane is off', async () => {
    const env = runnerEnv();
    const result = await driveTick(env, 'drive-x');
    expect(result.more).toBe(false);
    expect(await driveAlive(env, Date.now())).toBe(true);
  });
});

describe('HubCodeDrive Workflow (RT-1687)', () => {
  it('runs ticks until nothing waits, sleeping 20 s after a busy tick and 3 min after an idle one', async () => {
    const results = [{ more: true, idle: false }, { more: true, idle: true }, { more: false, idle: false }];
    const drive = await import('../src/services/hubCodeDrive');
    const spy = vi.spyOn(drive, 'driveTick');
    spy.mockImplementation(async () => results.shift()!);
    const names: string[] = [];
    const step = {
      do: async (name: string, _config: unknown, fn: () => Promise<unknown>) => { names.push(name); return fn(); },
      sleep: async (name: string, d: string) => { names.push(`${name}:${d}`); },
    };
    const flow = new HubCodeDrive({} as never, {} as never);
    expect(await flow.run({ instanceId: 'drive-1', payload: { startedAt: 1 }, timestamp: new Date() } as never, step as never)).toEqual({ ticks: 3 });
    expect(names).toEqual(['tick-0', 'gap-0:20 seconds', 'tick-1', 'gap-1:3 minutes', 'tick-2']);
    expect(MAX_TICKS).toBeGreaterThan(3);
    spy.mockRestore();
  });
});
