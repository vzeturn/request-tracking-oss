import { afterEach, describe, expect, it, vi } from 'vitest';
import type { OpsClient } from '../src/ai/opsAgent';
import type { Env } from '../src/env';
import { runHubCode } from '../src/services/hubCode';
import { heldFor, laneHolds, type HoldKind, type LaneHolds } from '../src/services/hubCodeHolds';
import { DISPATCH_NOTE } from '../src/services/cloudDispatch';
import { fakeClient, raw } from './acceptKit';
import { FULL, docsRequest, fakeRelay, fakeRunner, job, runnerEnv, step, tuningOf } from './hubCodeKit';

// RT-1621 review, finding 8 (owner rule 2026-11-29): one request per project at a time. The hub code lane starts
// nothing on a project with another open hub job, plan or ship, a live cloud session or another machine's claim; jobs
// of one tick still run side by side on different projects.

const OTHER = 'acme-two';
const BOTH = tuningOf({ ...FULL, hub_code_projects: ['pad-order', OTHER] });
const CODE = { 'src/app.ts': 'export const total = (a: number) => a;\n' };
const handoff = () => fakeClient([step({ action: 'handoff', reason: 'cần phiên' })]).client;
const setting = (env: Env, key: string, value: string) => raw(env).prepare('INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)').run(key, value, '2026-11-29T00:00:00Z');
const tick = (env: Env, now = Date.now()) => runHubCode(env, now, BOTH, { client: handoff(), runner: fakeRunner(CODE).runner, relay: fakeRelay().relay });
const iso = (ms: number) => new Date(ms).toISOString();
/** Another request of `project`, in progress (no hub job). */
async function busyRequest(env: Env, project = 'pad-order'): Promise<number> {
  const id = await docsRequest(env, 'medium', project);
  raw(env).prepare("UPDATE requests SET status = 'in_progress' WHERE id = ?").run(id);
  return id;
}

describe('one request per project in the hub code lane (RT-1621 review F8)', () => {
  afterEach(() => vi.restoreAllMocks());

  it('starts one job per project per tick: two approved requests of one project take two ticks', async () => {
    const env = runnerEnv();
    setting(env, 'hub_code_jobs_per_run', '8');
    const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
    const [a, b] = [await docsRequest(env, 'medium'), await docsRequest(env, 'medium')];
    expect(await tick(env)).toEqual(['handed_off']);
    expect([job(env, a)?.state, job(env, b)?.state]).toEqual(['handed_off', undefined]);
    expect(info.mock.calls.map((c) => String(c[0])).join('\n')).toMatch(new RegExp(`"event":"hub_code_project_busy".*${b}@pad-order:this_tick`));
    expect(await tick(env)).toEqual(['handed_off']);
    expect(job(env, b)?.state).toBe('handed_off');
  });

  it('still runs jobs side by side on different projects', async () => {
    const env = runnerEnv();
    setting(env, 'hub_code_jobs_per_run', '8');
    vi.spyOn(console, 'info').mockImplementation(() => undefined);
    const ids = [await docsRequest(env, 'medium'), await docsRequest(env, 'medium'), await docsRequest(env, 'medium', OTHER)];
    expect(await tick(env)).toEqual(['handed_off', 'handed_off']);
    expect(ids.map((id) => job(env, id)?.state)).toEqual(['handed_off', undefined, 'handed_off']);
  });

  it('skips a project a live cloud session works, and takes it once the session is gone', async () => {
    const env = runnerEnv();
    const now = Date.now();
    vi.spyOn(console, 'info').mockImplementation(() => undefined);
    const cloud = await busyRequest(env);
    raw(env).prepare("UPDATE requests SET claimed_by = 'cloud', claim_until = ?, waiting_on = 'scheduled', waiting_note = ?, waiting_until = ? WHERE id = ?")
      .run(iso(now + 3600_000), `${DISPATCH_NOTE} (test)`, iso(now + 3600_000), cloud);
    raw(env).prepare('INSERT INTO cloud_passes (request_id, session, expires_at, revoked, last_seen_at, created_at) VALUES (?, ?, ?, 0, ?, ?)')
      .run(cloud, 's1', Math.floor(now / 1000) + 3600, iso(now - 60_000), iso(now - 60_000));
    const id = await docsRequest(env, 'medium');
    expect((await laneHolds(env, now)).outside.has('pad-order')).toBe(true);
    expect(await tick(env, now)).toEqual([]);
    expect(job(env, id)).toBeUndefined();
    // The session's pass and claim run out: the project is free again.
    raw(env).prepare("UPDATE requests SET claimed_by = '', claim_until = ? WHERE id = ?").run(iso(now - 1000), cloud);
    raw(env).prepare('UPDATE cloud_passes SET revoked = 1 WHERE request_id = ?').run(cloud);
    expect(await tick(env, now)).toEqual(['handed_off']);
  });

  it("skips a project where another machine holds a request, but not for the hub's own claim or a claim that ran out", async () => {
    const env = runnerEnv();
    const now = Date.now();
    vi.spyOn(console, 'info').mockImplementation(() => undefined);
    const held = await busyRequest(env);
    raw(env).prepare("UPDATE requests SET claimed_by = 'imac', claim_until = ? WHERE id = ?").run(iso(now + 600_000), held);
    const id = await docsRequest(env, 'medium');
    expect(await tick(env, now)).toEqual([]);
    raw(env).prepare("UPDATE requests SET claimed_by = 'hub-ops' WHERE id = ?").run(held);
    expect((await laneHolds(env, now)).outside.has('pad-order')).toBe(false);
    raw(env).prepare("UPDATE requests SET claimed_by = 'imac', claim_until = ? WHERE id = ?").run(iso(now - 1000), held);
    expect(await tick(env, now)).toEqual(['handed_off']);
    expect(job(env, id)?.state).toBe('handed_off');
  });

  it("waits while the hub ships another request of the project, then starts", async () => {
    const env = runnerEnv();
    const now = Date.now();
    vi.spyOn(console, 'info').mockImplementation(() => undefined);
    const shipped = await busyRequest(env);
    raw(env).prepare("INSERT INTO hub_ship_jobs (request_id, project_id, merge_sha, state, created_at, updated_at) VALUES (?, 'pad-order', ?, 'verifying', ?, ?)")
      .run(shipped, 'c'.repeat(40), iso(now), iso(now));
    const id = await docsRequest(env, 'medium');
    expect(await tick(env, now)).toEqual([]);
    raw(env).prepare("UPDATE hub_ship_jobs SET state = 'delivered' WHERE request_id = ?").run(shipped);
    expect(await tick(env, now)).toEqual(['handed_off']);
    expect(job(env, id)?.state).toBe('handed_off');
  });

  it('waits while another request of the project has a running hub job or an active plan', async () => {
    const env = runnerEnv();
    const now = Date.now();
    vi.spyOn(console, 'info').mockImplementation(() => undefined);
    const other = await busyRequest(env);
    raw(env).prepare("INSERT INTO hub_code_jobs (request_id, round_key, repo, state, created_at) VALUES (?, 'r1', 'o/r', 'running', ?)").run(other, iso(now - 60_000));
    const id = await docsRequest(env, 'medium');
    expect(heldFor(await laneHolds(env, now), 'pad-order', id)).toBe('running');
    expect(await tick(env, now)).toEqual([]);
    // A running job that no loop carries and that started a tick's wall ago is lost, not a hold.
    expect(heldFor(await laneHolds(env, now + 21 * 60_000), 'pad-order', id)).toBe('');
    raw(env).prepare("UPDATE hub_code_jobs SET state = 'handed_off' WHERE request_id = ?").run(other);
    raw(env).prepare("UPDATE requests SET status = 'approved' WHERE id = ?").run(other);
    const round = (raw(env).prepare('SELECT decided_at FROM requests WHERE id = ?').get(other) as { decided_at: string }).decided_at;
    raw(env).prepare("INSERT INTO hub_code_plans (request_id, round_key, slices, state, created_at, updated_at) VALUES (?, ?, '[]', 'active', ?, ?)").run(other, round, iso(now), iso(now));
    expect(heldFor(await laneHolds(env, now), 'pad-order', id)).toBe('plan');
    expect(heldFor(await laneHolds(env, now), 'pad-order', other)).toBe('');
    // A plan whose request waits on someone does not hold the project.
    raw(env).prepare("UPDATE requests SET waiting_on = 'owner' WHERE id = ?").run(other);
    expect(heldFor(await laneHolds(env, now), 'pad-order', id)).toBe('');
  });

  it('a paused job holds its project for new jobs; its resume waits while another machine works the project', async () => {
    const env = runnerEnv();
    vi.spyOn(console, 'info').mockImplementation(() => undefined);
    const MIN = 60_000;
    const t0 = Date.now();
    const clock = { t: t0 };
    const inner = fakeClient([step({ action: 'read', paths: ['src/app.ts'] }), step({ action: 'edit', edits: [{ path: 'src/app.ts', old: 'a;', new: 'a + 1;' }] }),
      step({ action: 'run', cmd: 'pnpm vitest run test/app.test.ts' }), step({ action: 'finish', summary: 'fix total' })]);
    const client: OpsClient = { beta: { messages: { create: async (params) => { clock.t += MIN; return inner.client.beta.messages.create(params); } } } };
    const deps = { client, runner: fakeRunner({ ...CODE, 'test/app.test.ts': 'x\n' }).runner, relay: fakeRelay().relay, clock: () => clock.t };
    const paused = await docsRequest(env, 'medium');
    expect(await runHubCode(env, t0, BOTH, { ...deps, deadline: t0 + 4 * MIN })).toEqual(['paused']);
    const fresh = await docsRequest(env, 'medium');
    const machine = await busyRequest(env);
    const t1 = t0 + 5 * MIN;
    clock.t = t1;
    raw(env).prepare("UPDATE requests SET claimed_by = 'imac', claim_until = ? WHERE id = ?").run(iso(t1 + 10 * MIN), machine);
    expect(await runHubCode(env, t1, BOTH, { ...deps, deadline: t1 + 14 * MIN })).toEqual([]);
    expect(job(env, paused)?.state).toBe('running');
    expect(job(env, fresh)).toBeUndefined();
    raw(env).prepare('UPDATE requests SET claim_until = ? WHERE id = ?').run(iso(t1 - 1000), machine);
    expect(await runHubCode(env, t1, BOTH, { ...deps, deadline: t1 + 14 * MIN })).toEqual(['done']);
    expect(job(env, fresh)).toBeUndefined();
    expect(await tick(env, t1)).toEqual(['handed_off']);
    expect(job(env, fresh)?.state).toBe('handed_off');
  });

  it('never takes a request that needs the iMac', async () => {
    const env = runnerEnv();
    const id = await docsRequest(env, 'medium');
    raw(env).prepare('UPDATE requests SET requires_imac = 1 WHERE id = ?').run(id);
    expect(await tick(env)).toEqual([]);
    expect(job(env, id)).toBeUndefined();
  });

  it('heldFor: own holds never count; a resume is not held back by another paused job', () => {
    const kinds = (...k: HoldKind[]) => new Set<HoldKind>(k);
    const holds: LaneHolds = { hub: new Map([['p', new Map([[1, kinds('paused')], [2, kinds('running', 'plan')]])], ['q', new Map([[3, kinds('paused')]])]]), outside: new Set(['c']) };
    expect(heldFor(holds, 'p', 1)).toBe('running+plan');
    expect(heldFor(holds, 'p', 2)).toBe('paused');
    expect(heldFor(holds, 'p', 2, { resume: true })).toBe('');
    expect(heldFor(holds, 'q', 3, { resume: true })).toBe('');
    expect(heldFor(holds, 'q', 4)).toBe('paused');
    expect(heldFor(holds, 'c', 9, { resume: true })).toBe('outside');
    expect(heldFor(holds, 'free', 9)).toBe('');
  });
});
