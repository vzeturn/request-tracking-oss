import { describe, expect, it } from 'vitest';
import { createRequest } from '../src/services/requests';
import { act } from '../src/services/workflow';
import { fireStandby, dispatchNext, FIRE_GAP_MS } from '../src/services/cloudDispatch';
import { ingestClaudeLimits } from '../src/services/claudeAccounts';
import { claimWork, watcherCheckin } from '../src/services/fleet';
import {
  activeRuntime, FAIL_LIMIT, markProbe, machineRuntime, PROBE_GAP_MS, recordWake, refreshRuntime, routineRuntime, runtimeHealth, runtimeStatus, SILENT_WAKE_MS,
} from '../src/services/sessionRuntime';
import { DRILL_EVERY_MS, DRILL_TIMEOUT_MS, runRuntimeDrill } from '../src/services/runtimeDrill';
import { runtimeFindings } from '../src/services/healthCheck';
import { FEATURE, OWNER, PARTNER, ctxOf, testEnv } from './d1';

/** RT-0508 / ADR 0077: AI sessions start through a runtime port; machines are the fallback, drilled weekly. */
async function setup() {
  const env = testEnv({
    FILE_LINK_SECRET: 'test-secret', CLOUD_DISPATCH_TOKEN: 'dispatch-secret',
    ROUTINE_FIRE_URL: 'https://api.test/fire', ROUTINE_FIRE_TOKEN: 'fire-token',
    OPS_VAULT_KEY: btoa(String.fromCharCode(...new Uint8Array(32).fill(7))),
  } as never);
  await env.DB.prepare("INSERT INTO settings (key, value, updated_at) VALUES ('dispatch_tuning', '{\"min_queue_to_wake\":1}', '2026-01-01T00:00:00Z')").run(); // RT-1044: one request wakes
  await env.DB.prepare("UPDATE projects SET github = 'example-org/acme-pad-order' WHERE id = 'pad-order'").run();
  const created = await createRequest(ctxOf(env, PARTNER), { ...FEATURE, priority: 'normal' }); // a hard request may go to a machine when no cloud session works it (#701)
  await act(ctxOf(env, OWNER), created.id, 'approve');
  return { env, id: created.id };
}

const answer = (status: number, body = '') => async () => new Response(body, { status });
const none = () => undefined;

describe('session runtime port', () => {
  it('the routine adapter wakes a session with the beta header and reports refusals and network errors', async () => {
    const seen: RequestInit[] = [];
    const ok = routineRuntime(async (_url, init) => { seen.push(init!); return new Response('{}', { status: 200 }); });
    const target = { name: 'account-1' as const, url: 'https://api.test/fire', token: 't', plan: 'max' as const, sessions: 12, fires: 6 };
    expect(await ok.wake!(target)).toEqual({ ok: true });
    expect((seen[0].headers as Record<string, string>)['anthropic-beta']).toBe('experimental-cc-routine-2026-04-01');
    expect(await routineRuntime(answer(404, 'gone')).wake!(target)).toMatchObject({ ok: false, status: 404, detail: 'gone' });
    const down = routineRuntime(async () => { throw new Error('dns'); });
    expect(await down.wake!(target)).toMatchObject({ ok: false, status: 0, detail: expect.stringContaining('dns') });
    expect(machineRuntime).toMatchObject({ name: 'machine', wake: null, holdsMachines: false });
  });

  it('switches to machines after repeated refusals, lets them claim, probes hourly and comes back', async () => {
    const { env, id } = await setup();
    const t0 = Date.now();
    await env.DB.prepare("UPDATE requests SET priority = 'normal' WHERE id = ?").bind(id).run(); // a hard request is released to machines (RT-1076 follow-up)
    await watcherCheckin(env, { machine: 'imac', free_units: 5 });
    expect(await claimWork(env, { machine: 'imac', id })).toMatchObject({ claimed: false, reason: expect.stringContaining('cloud') });

    for (let i = 0; i < FAIL_LIMIT; i++) {
      await expect(fireStandby(env, t0 + i * FIRE_GAP_MS, answer(410, 'routine API removed'))).rejects.toThrow('410');
    }
    const health = await runtimeHealth(env);
    expect(health.down_since).not.toBe('');
    expect(await runtimeFindings(env, t0 + 2 * FIRE_GAP_MS)).toEqual([expect.objectContaining({ key: 'runtime_primary_down', severity: 'high' })]);
    // Down: the hub wakes nothing between probes and machines take what the cloud would keep.
    let fired = 0;
    const counting = async () => { fired++; return new Response('{}', { status: 200 }); };
    const probeAt = Date.parse(health.down_since) + 10 * 60_000;
    expect(await fireStandby(env, probeAt, counting)).toBe('fired'); // first probe right away
    expect(fired).toBe(1);
    expect(await fireStandby(env, probeAt + FIRE_GAP_MS, counting)).toBe('idle');
    expect(fired).toBe(1);
    expect((await activeRuntime(env, probeAt + FIRE_GAP_MS)).runtime.name).toBe('machine');
    expect(await claimWork(env, { machine: 'imac', id }, probeAt + FIRE_GAP_MS)).toMatchObject({ claimed: true });
    await env.DB.prepare("UPDATE requests SET claimed_by = '' WHERE id = ?").bind(id).run();

    // The probed session calls in and takes a pass: the routine is back.
    expect(await dispatchNext(env, none, probeAt + 60_000)).toMatchObject({ state: 'work' });
    expect((await activeRuntime(env, probeAt + PROBE_GAP_MS / 2)).runtime.name).toBe('routine');
    expect((await runtimeStatus(env, probeAt)).week).toEqual(expect.arrayContaining([
      expect.objectContaining({ runtime: 'routine', attempts: FAIL_LIMIT + 1, ok: 1, failed: FAIL_LIMIT }),
    ]));
  });

  it('a usage limit is the account\'s, not the runtime\'s; a wake no session answers counts as a failure', async () => {
    const { env } = await setup();
    const t0 = Date.now();
    for (let i = 0; i < FAIL_LIMIT + 1; i++) await recordWake(env, { ok: false, status: 429, detail: 'limit', retryAfter: null }, t0);
    expect(await runtimeHealth(env)).toMatchObject({ failures: 0, down_since: '' });
    await recordWake(env, { ok: true }, t0);
    await recordWake(env, { ok: false, status: 500, detail: 'x', retryAfter: null }, t0 + 1);
    await activeRuntime(env, t0 + SILENT_WAKE_MS + 1);
    expect(await runtimeHealth(env)).toMatchObject({ failures: FAIL_LIMIT, down_since: expect.any(String), last_error: expect.stringContaining('không gọi về hub') });
  });
});

describe('weekly fallback drill', () => {
  it('files a machine-only request weekly and records how it ended', async () => {
    const { env } = await setup();
    await env.DB.prepare("INSERT INTO projects (id, name, org, description, repo_path, active, sort, created_at) VALUES ('request-tracking', 'Request Tracking', 'sr', '', '~/Projects/request-tracking', 1, 100, '2026-11-01T00:00:00.000Z')").run();
    const t0 = Date.now();
    const first = await runRuntimeDrill(env, t0);
    expect(first.filed).not.toBeNull();
    const request = await env.DB.prepare('SELECT status, requires_imac, origin FROM requests WHERE id = ?').bind(first.filed).first();
    expect(request).toMatchObject({ status: 'approved', requires_imac: 1, origin: 'ai_grant' });
    // A cloud session never takes it; a machine does.
    expect(await dispatchNext(env, none, t0)).not.toMatchObject({ project_id: 'request-tracking' });
    expect((await runRuntimeDrill(env, t0 + 60_000)).filed).toBeNull();

    await env.DB.prepare("UPDATE requests SET status = 'delivered', delivered_at = ? WHERE id = ?").bind(new Date(t0 + 30 * 60_000).toISOString(), first.filed).run();
    expect((await runRuntimeDrill(env, t0 + 31 * 60_000)).settled).toEqual([expect.objectContaining({ outcome: 'ok' })]);
    const status = await runtimeStatus(env, t0 + 31 * 60_000);
    expect(status.drills[0]).toMatchObject({ outcome: 'ok', latency_min: 30 });
    expect(status.week).toEqual(expect.arrayContaining([expect.objectContaining({ runtime: 'machine', ok: 1, success_pct: 100 })]));

    // Next week: a drill nobody finishes fails after the timeout and shows in the health check.
    const second = await runRuntimeDrill(env, t0 + DRILL_EVERY_MS);
    expect(second.filed).not.toBeNull();
    expect((await runRuntimeDrill(env, t0 + DRILL_EVERY_MS + DRILL_TIMEOUT_MS + 1)).settled).toEqual([expect.objectContaining({ outcome: 'failed' })]);
    expect(await runtimeFindings(env, t0 + DRILL_EVERY_MS + DRILL_TIMEOUT_MS + 2)).toEqual([expect.objectContaining({ key: 'runtime_drill_failed' })]);
  });
});

describe('a measuring wake (RT-0707)', () => {
  const push = (env: Awaited<ReturnType<typeof setup>>['env'], machine: string, at: number) => ingestClaudeLimits(env, {
    account: '1', machine, reading_at: new Date(at).toISOString(), seven_day: { used_percentage: 10, resets_at: new Date(at + 72 * 3600_000).toISOString() },
  }, at);

  it('a cloud session reading since the wake answers it: no failure', async () => {
    const { env } = await setup();
    const t0 = Date.now();
    await recordWake(env, { ok: true }, t0);
    await push(env, 'cloud-a1', t0 + 2 * 60_000);
    const health = await refreshRuntime(env, t0 + SILENT_WAKE_MS + 1);
    expect([health.failures, health.unanswered_since, health.down_since]).toEqual([0, '', '']);
  });

  it('a machine reading does not answer: the silent wake still fails', async () => {
    const { env } = await setup();
    const t0 = Date.now();
    await recordWake(env, { ok: true }, t0);
    await push(env, 'imac', t0 + 2 * 60_000);
    const health = await refreshRuntime(env, t0 + SILENT_WAKE_MS + 1);
    expect(health.failures).toBe(1);
  });

  it('a cloud reading after the probe ends the outage', async () => {
    const { env } = await setup();
    const t0 = Date.now();
    for (let i = 0; i < FAIL_LIMIT; i++) await recordWake(env, { ok: false, status: 410, detail: 'gone' }, t0 + i);
    const down = await runtimeHealth(env);
    expect(down.down_since).not.toBe('');
    const probeAt = t0 + 10 * 60_000;
    await markProbe(env, probeAt);
    await push(env, 'cloud-a1', probeAt + 60_000);
    expect((await refreshRuntime(env, probeAt + 2 * 60_000)).down_since).toBe('');
  });
});
