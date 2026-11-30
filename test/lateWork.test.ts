import { afterEach, describe, expect, it, vi } from 'vitest';
import { setCloudDispatch } from '../src/services/cloudOff';
import { DEFAULT_TUNING, parseTuning } from '../src/services/dispatchTuning';
import { claimWork, watcherCheckin } from '../src/services/fleet';
import { checkLateWork, LATE_WORK_DEDUPE, lateWorkLimits } from '../src/services/lateWork';
import { createRequest } from '../src/services/requests';
import { act } from '../src/services/workflow';
import { FEATURE, OWNER, PARTNER, ctxOf, testEnv } from './d1';

/** RT-1437: late work nobody does (cloud off, a machine holding without working, an incident not started) reaches a person. */
const MIN = 60_000;
const iso = (ms: number): string => new Date(ms).toISOString();
type TestEnv = ReturnType<typeof testEnv>;

async function setup(): Promise<TestEnv> {
  const env = testEnv({ FILE_LINK_SECRET: 'test-secret', CLOUD_DISPATCH_TOKEN: 'dispatch-secret' } as never);
  await env.DB.prepare("UPDATE projects SET github = 'example-org/acme-pad-order' WHERE id = 'pad-order'").run();
  return env;
}
async function approved(env: TestEnv, extra: { type?: string; priority?: string } = {}): Promise<number> {
  const made = await createRequest(ctxOf(env, PARTNER), { ...FEATURE, priority: 'normal' });
  await act(ctxOf(env, OWNER), made.id, 'approve');
  if (extra.type) await env.DB.prepare('UPDATE requests SET type = ?, priority = ? WHERE id = ?').bind(extra.type, extra.priority ?? 'normal', made.id).run();
  return made.id;
}
/** A scheduled request due `dueAgo` minutes ago, last written `touchedAgo` minutes ago, held by nobody. */
async function due(env: TestEnv, now: number, dueAgo: number, touchedAgo = dueAgo + 30): Promise<number> {
  const id = await approved(env);
  await env.DB.prepare("UPDATE requests SET status = 'in_progress', waiting_on = 'scheduled', waiting_until = ?, waiting_note = 'Làm tiếp', updated_at = ?, claimed_by = '', claim_until = '' WHERE id = ?")
    .bind(iso(now - dueAgo * MIN), iso(now - touchedAgo * MIN), id).run();
  return id;
}
/** An in-progress request a machine holds under a live lease, claimed `claimedAgo` and last written `touchedAgo` minutes ago. */
async function held(env: TestEnv, now: number, touchedAgo: number, claimedAgo: number): Promise<number> {
  const id = await approved(env);
  await env.DB.prepare("UPDATE requests SET status = 'in_progress', waiting_on = '', updated_at = ?, claimed_by = 'imac', claim_until = ?, claimed_at = ?, claim_account = 'imac' WHERE id = ?")
    .bind(iso(now - touchedAgo * MIN), iso(now + 60 * MIN), iso(now - claimedAgo * MIN), id).run();
  return id;
}
const alerts = (env: TestEnv) => env.DB.prepare("SELECT playbook, tier, phase, title, body, settled_at FROM owner_alerts WHERE dedupe = ? ORDER BY id")
  .bind(LATE_WORK_DEDUPE).all<{ playbook: string; tier: string; phase: string; title: string; body: string; settled_at: string }>().then((r) => r.results);
const openAlerts = async (env: TestEnv) => (await alerts(env)).filter((a) => a.settled_at === '' && a.phase !== 'done');
const code = (id: number): string => `RT-${String(id).padStart(4, '0')}`;

afterEach(() => vi.restoreAllMocks());

describe('late work limits (RT-1437, config not hardcode)', () => {
  it('has defaults, takes stored values, and falls back to the defaults past late_alert_until', () => {
    const now = Date.parse('2026-11-28T00:00:00Z');
    expect(lateWorkLimits(DEFAULT_TUNING, now)).toEqual({ dueMinutes: 60, incidentMinutes: 30, machineIdleMinutes: 60 });
    const stored = parseTuning(JSON.stringify({ late_due_alert_minutes: 90, late_incident_alert_minutes: 15, machine_idle_release_minutes: 120 }));
    expect(lateWorkLimits(stored, now)).toEqual({ dueMinutes: 90, incidentMinutes: 15, machineIdleMinutes: 120 });
    const future = parseTuning(JSON.stringify({ late_due_alert_minutes: 90, late_alert_until: '2026-11-29T00:00:00Z' }));
    expect(lateWorkLimits(future, now).dueMinutes).toBe(90);
    const past = parseTuning(JSON.stringify({ late_due_alert_minutes: 90, late_alert_until: '2026-11-27T00:00:00Z' }));
    expect(lateWorkLimits(past, now).dueMinutes).toBe(60);
    // out of range keeps the default
    expect(parseTuning(JSON.stringify({ machine_idle_release_minutes: 5 })).machine_idle_release_minutes).toBe(60);
  });
});

describe('due scheduled work while cloud dispatch is off (RT-1437)', () => {
  it('raises one high alert for a due request nobody claimed past the threshold, and the iMac can still claim it', async () => {
    const env = await setup();
    const now = Date.now();
    await setCloudDispatch(ctxOf(env, OWNER), { off: true, reason: 'chủ dự án tắt' }, now - 120 * MIN);
    const late = await due(env, now, 75);
    const early = await due(env, now, 20);
    const first = await checkLateWork(env, now);
    expect(first.fresh).toEqual([late]);
    const open = await openAlerts(env);
    expect(open).toHaveLength(1);
    expect(open[0]).toMatchObject({ playbook: 'hub_late_work', tier: 'high' });
    expect(open[0]?.body).toContain(code(late));
    expect(open[0]?.body).not.toContain(code(early));
    // the next round says nothing new
    expect((await checkLateWork(env, now + 5 * MIN)).fresh).toEqual([]);
    expect(await alerts(env)).toHaveLength(1);
    // the iMac path takes it (cloud-first does not hold it back while cloud is off)
    await watcherCheckin(env, { machine: 'imac', free_units: 4 });
    expect((await claimWork(env, { machine: 'imac', id: late }, now)).claimed).toBe(true);
  });

  it('says nothing about due work while the cloud takes it', async () => {
    const env = await setup();
    const now = Date.now();
    await due(env, now, 75);
    expect((await checkLateWork(env, now)).items).toEqual([]);
    expect(await alerts(env)).toEqual([]);
  });

  it('finishes the alert with a done notice once nothing is late', async () => {
    const env = await setup();
    const now = Date.now();
    await setCloudDispatch(ctxOf(env, OWNER), { off: true, reason: 'chủ dự án tắt' }, now - 120 * MIN);
    const late = await due(env, now, 75);
    await checkLateWork(env, now);
    await env.DB.prepare("UPDATE requests SET waiting_on = '', updated_at = ? WHERE id = ?").bind(iso(now + MIN), late).run();
    await checkLateWork(env, now + 5 * MIN);
    expect(await openAlerts(env)).toEqual([]);
    expect((await alerts(env)).some((a) => a.phase === 'done')).toBe(true);
  });

  it('raises a new alert with the newly late request while an earlier one is still open', async () => {
    const env = await setup();
    const now = Date.now();
    await setCloudDispatch(ctxOf(env, OWNER), { off: true, reason: 'chủ dự án tắt' }, now - 120 * MIN);
    await due(env, now, 75);
    await checkLateWork(env, now);
    const later = await due(env, now, 50);
    const next = await checkLateWork(env, now + 15 * MIN);
    expect(next.fresh).toEqual([later]);
    const open = await openAlerts(env);
    expect(open).toHaveLength(1);
    expect(open[0]?.body).toContain(code(later));
  });
});

describe('incidents nobody starts (RT-1437, RT-1434)', () => {
  it('alerts an approved incident not started past the threshold, whatever the cloud state', async () => {
    const env = await setup();
    const now = Date.now();
    const incident = await approved(env, { type: 'bug', priority: 'high' });
    const fresh = await approved(env, { type: 'bug', priority: 'urgent' });
    const ordinary = await approved(env);
    await env.DB.prepare('UPDATE requests SET updated_at = ? WHERE id IN (?, ?)').bind(iso(now - 40 * MIN), incident, ordinary).run();
    await env.DB.prepare('UPDATE requests SET updated_at = ? WHERE id = ?').bind(iso(now - 10 * MIN), fresh).run();
    // a machine holding it without starting it does not hide it
    await env.DB.prepare("UPDATE requests SET claimed_by = 'imac', claim_until = ?, claimed_at = ? WHERE id = ?").bind(iso(now + 60 * MIN), iso(now - 5 * MIN), incident).run();
    const result = await checkLateWork(env, now);
    expect(result.fresh).toEqual([incident]);
    expect((await openAlerts(env))[0]?.body).toContain(code(incident));
  });
});

describe('machine claims with no progress (RT-1437)', () => {
  it('releases a claim held past the threshold with no write since, records it and alerts', async () => {
    const env = await setup();
    const now = Date.now();
    const stale = await held(env, now, 180, 90);
    const working = await held(env, now, 10, 90);
    const result = await checkLateWork(env, now);
    expect(result.released).toEqual([stale]);
    expect(result.fresh).toEqual([stale]);
    const row = (id: number) => env.DB.prepare('SELECT claimed_by, updated_at FROM requests WHERE id = ?').bind(id).first<{ claimed_by: string; updated_at: string }>();
    expect((await row(stale))?.claimed_by).toBe('');
    // the release is not activity: updated_at stays
    expect((await row(stale))?.updated_at).toBe(iso(now - 180 * MIN));
    expect((await row(working))?.claimed_by).toBe('imac');
    const events = await env.DB.prepare("SELECT kind, detail FROM events WHERE request_id = ? AND kind = 'machine_claim_released'").bind(stale).all<{ kind: string; detail: string }>();
    expect(events.results).toHaveLength(1);
    expect(events.results[0]?.detail).toContain('imac');
    expect((await openAlerts(env))[0]?.body).toContain(code(stale));
  });

  it('a fresh claim on old work gets time to start; a machine renewing a due claim without writing is alerted, then released once', async () => {
    const env = await setup();
    const now = Date.now();
    // RT-1437: the watcher renews a due scheduled claim every few minutes (claimed_at resets each time), its sessions write nothing
    const looping = await held(env, now, 300, 5);
    await env.DB.prepare("UPDATE requests SET waiting_on = 'scheduled', waiting_until = ? WHERE id = ?").bind(iso(now - 240 * MIN), looping).run();
    const renew = (at: number) => env.DB.prepare('UPDATE requests SET claimed_by = ?, claim_until = ?, claimed_at = ? WHERE id = ?')
      .bind('imac', iso(at + 120 * MIN), iso(at), looping).run();
    const holder = async () => (await env.DB.prepare('SELECT claimed_by FROM requests WHERE id = ?').bind(looping).first<{ claimed_by: string }>())?.claimed_by;
    expect((await checkLateWork(env, now)).items).toEqual([]); // just claimed: a session starting up
    await renew(now + 10 * MIN);
    const alerted = await checkLateWork(env, now + 15 * MIN);
    expect(alerted.fresh).toEqual([looping]);
    expect(alerted.released).toEqual([]);
    expect(await holder()).toBe('imac');
    await renew(now + 55 * MIN);
    const released = await checkLateWork(env, now + 60 * MIN);
    expect(released.released).toEqual([looping]);
    expect(released.fresh).toEqual([]); // same stall: no second alert
    expect(await holder()).toBe('');
    // claimed again in the same stall: neither released again nor alerted again
    await renew(now + 62 * MIN);
    const again = await checkLateWork(env, now + 65 * MIN);
    expect(again.released).toEqual([]);
    expect(again.fresh).toEqual([]);
    expect(await holder()).toBe('imac');
    const events = await env.DB.prepare("SELECT COUNT(*) AS n FROM events WHERE request_id = ? AND kind = 'machine_claim_released'").bind(looping).first<{ n: number }>();
    expect(events?.n).toBe(1);
  });

  it('leaves alone a machine claim on work waiting on someone, or scheduled for later', async () => {
    const env = await setup();
    const now = Date.now();
    const owner = await held(env, now, 300, 120);
    await env.DB.prepare("UPDATE requests SET waiting_on = 'owner' WHERE id = ?").bind(owner).run();
    const later = await held(env, now, 300, 120);
    await env.DB.prepare("UPDATE requests SET waiting_on = 'scheduled', waiting_until = ? WHERE id = ?").bind(iso(now + 30 * MIN), later).run();
    const cloud = await held(env, now, 300, 120);
    await env.DB.prepare("UPDATE requests SET claimed_by = 'cloud' WHERE id = ?").bind(cloud).run();
    const result = await checkLateWork(env, now);
    expect(result.items).toEqual([]);
    expect(result.released).toEqual([]);
  });
});
