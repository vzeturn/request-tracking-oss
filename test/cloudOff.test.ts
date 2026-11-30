import { describe, expect, it } from 'vitest';
import type { Env } from '../src/env';
import { handleDispatch } from '../src/mcp/dispatch';
import { startCanary } from '../src/services/accountCanary';
import { cloudFirst, fireStandby } from '../src/services/cloudDispatch';
import { CLOUD_OFF_IDLE, cloudOff, parseCloudOff, setCloudDispatch, SETTING_CLOUD_OFF } from '../src/services/cloudOff';
import { wakeOne } from '../src/services/dispatchCoordinator';
import { claimWork, watcherCheckin } from '../src/services/fleet';
import { createRequest } from '../src/services/requests';
import { fireRoadmapSync, GRACE_MS } from '../src/services/roadmapArtifact';
import { runtimeStatus } from '../src/services/sessionRuntime';
import { getSetting } from '../src/services/settings';
import { AGENT, FEATURE, OWNER, PARTNER, approveIfPending, ctxOf, testEnv } from './d1';

/** RT-1312 (ADR 0150): a runtime switch that sends every request to the iMac watcher and wakes no cloud routine. */

const H = 3_600_000;
const FIRE = { ROUTINE_FIRE_URL: 'https://api.test/fire-1', ROUTINE_FIRE_TOKEN: 'one', CLOUD_DISPATCH_TOKEN: 'dispatch-secret' };

async function setup(): Promise<{ env: Env; id: number }> {
  const env = testEnv({ FILE_LINK_SECRET: 'test-secret', ...FIRE } as never);
  await env.DB.prepare("INSERT INTO settings (key, value, updated_at) VALUES ('dispatch_tuning', '{\"min_queue_to_wake\":1}', '2026-01-01T00:00:00Z')").run();
  await env.DB.prepare("UPDATE projects SET github = 'example-org/acme-pad-order' WHERE id = 'pad-order'").run();
  const made = await createRequest(ctxOf(env, PARTNER), { ...FEATURE, priority: 'normal', title: 'Việc thường của đối tác' });
  await approveIfPending(ctxOf(env, OWNER), made.id);
  return { env, id: made.id };
}
function recorder() {
  const urls: string[] = [];
  const fetcher = (async (url: string) => { urls.push(url); return new Response('{"type":"routine_fire"}'); }) as unknown as typeof fetch;
  return { urls, fetcher };
}
const turnOff = (env: Env, now: number, hours?: number) =>
  setCloudDispatch(ctxOf(env, OWNER), { off: true, reason: 'chủ dự án: mọi việc về iMac', ...(hours ? { hours } : {}) }, now);

describe('cloud dispatch switch: reading', () => {
  const now = Date.parse('2026-11-26T12:00:00Z');
  it('is on when empty, unreadable, off false or expired', () => {
    expect(parseCloudOff('', now).off).toBe(false);
    expect(parseCloudOff('{bad', now).off).toBe(false);
    expect(parseCloudOff(JSON.stringify({ off: false, until: '' }), now).off).toBe(false);
    expect(parseCloudOff(JSON.stringify({ off: 'yes' }), now).off).toBe(false);
    expect(parseCloudOff(JSON.stringify({ off: true, until: '2026-11-26T11:59:59Z' }), now).off).toBe(false);
    expect(parseCloudOff(JSON.stringify({ off: true, until: 'soon' }), now).off).toBe(false);
  });

  it('is off until cleared when until is empty, and until a later until', () => {
    expect(parseCloudOff(JSON.stringify({ off: true, until: '', reason: 'iMac làm hết' }), now)).toEqual({ off: true, until: '', reason: 'iMac làm hết' });
    expect(parseCloudOff(JSON.stringify({ off: true }), now)).toMatchObject({ off: true, until: '' });
    expect(parseCloudOff(JSON.stringify({ off: true, until: '2026-11-27T00:00:00Z' }), now)).toMatchObject({ off: true, until: '2026-11-27T00:00:00Z' });
  });
});

describe('set_cloud_dispatch', () => {
  it('is written by the owner or the iMac AI only, needs a reason to turn off, and off=false clears it', async () => {
    const env = testEnv();
    const now = Date.now();
    await expect(setCloudDispatch(ctxOf(env, PARTNER), { off: true, reason: 'x' }, now)).rejects.toThrow(/Chỉ chủ dự án/);
    await expect(setCloudDispatch(ctxOf(env, OWNER), { off: true }, now)).rejects.toThrow(/reason/);
    await expect(setCloudDispatch(ctxOf(env, OWNER), { off: true, reason: 'x', hours: 0 }, now)).rejects.toThrow(/hours/);
    await expect(setCloudDispatch(ctxOf(env, OWNER), { off: 'true', reason: 'x' }, now)).rejects.toThrow(/off/);
    const off = await setCloudDispatch(ctxOf(env, AGENT), { off: true, reason: 'theo lời chủ dự án' }, now);
    expect(off).toMatchObject({ off: true, until: '', reason: 'theo lời chủ dự án' });
    expect(off.line).toContain('TẮT đến khi bật lại');
    expect((await setCloudDispatch(ctxOf(env, PARTNER), {}, now)).off).toBe(true); // reading is not a write
    expect((await setCloudDispatch(ctxOf(env, OWNER), { off: false }, now)).off).toBe(false);
    expect(await getSetting(env, SETTING_CLOUD_OFF)).toBe('');
  });

  it('holds for its hours, then the cloud is back by itself', async () => {
    const env = testEnv();
    const now = Date.now();
    expect((await turnOff(env, now, 2)).until).toBe(new Date(now + 2 * H).toISOString());
    expect(await cloudOff(env, now + H)).toBe(true);
    expect(await cloudOff(env, now + 3 * H)).toBe(false);
  });

  it('shows one line in runtime_status', async () => {
    const env = testEnv();
    expect((await runtimeStatus(env)).cloud_dispatch).toBe('Cloud nhận việc: bật');
    await turnOff(env, Date.now());
    expect((await runtimeStatus(env)).cloud_dispatch).toContain('Cloud nhận việc: TẮT');
  });
});

describe('cloud dispatch off: the iMac takes the work (RT-1312)', () => {
  it('cloudFirst lets a machine take a normal request of a GitHub project; expired or cleared is cloud-first again', async () => {
    const { env, id } = await setup();
    const now = Date.now();
    expect(await cloudFirst(env, id, now)).toContain('cloud làm trước');
    await turnOff(env, now, 0.01); // 36 s, well inside the cloud's grace window (CLOUD_GRACE_MS)
    expect(await cloudFirst(env, id, now)).toBe('');
    expect(await claimWork(env, { machine: 'imac', id })).toMatchObject({ claimed: true });
    await env.DB.prepare("UPDATE requests SET claimed_by = '', claim_until = '' WHERE id = ?").bind(id).run();
    expect(await cloudFirst(env, id, now + 60_000)).toContain('cloud làm trước'); // expired
    await turnOff(env, now);
    expect(await cloudFirst(env, id, now)).toBe('');
    await setCloudDispatch(ctxOf(env, OWNER), { off: false }, now);
    expect(await cloudFirst(env, id, now)).toContain('cloud làm trước'); // cleared
  });

  it('the standby round wakes no routine and says why; once cleared it fires as before', async () => {
    const { env } = await setup();
    const now = Date.now();
    const { urls, fetcher } = recorder();
    await turnOff(env, now);
    expect(await fireStandby(env, now, fetcher)).toBe('off');
    expect(urls).toEqual([]);
    await setCloudDispatch(ctxOf(env, OWNER), { off: false }, now);
    expect(await fireStandby(env, now, fetcher)).toBe('fired');
    expect(urls).toEqual(['https://api.test/fire-1']);
  });

  it('an event wakes no routine while off, and does after the switch expired', async () => {
    const { env } = await setup();
    const now = Date.now();
    const { urls, fetcher } = recorder();
    await turnOff(env, now, 1);
    expect(await wakeOne(env, now, 'acme', [], fetcher)).toBe('off');
    expect(urls).toEqual([]);
    expect(await wakeOne(env, now + 2 * H, 'acme', [], fetcher)).toBe('fired');
    expect(urls).toEqual(['https://api.test/fire-1']);
  });

  it('answers a cloud session with a gated idle so it ends', async () => {
    const { env } = await setup();
    await turnOff(env, Date.now());
    const response = await handleDispatch(env, new Request('https://rt.test/mcp/dispatch', {
      method: 'POST', headers: { Authorization: 'Bearer dispatch-secret', 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'batch', project_id: 'pad-order', wait: true }),
    }), () => undefined);
    const body = await response.json() as { state: string; reason: string; wait_seconds?: number; session_budget: { idle_minutes: number } };
    expect(body).toMatchObject({ state: 'idle', reason: CLOUD_OFF_IDLE, session_budget: { idle_minutes: 0 } });
    expect(body.wait_seconds).toBeUndefined();
  });

  it('tells the watcher in its check-in reply', async () => {
    const env = testEnv();
    expect((await watcherCheckin(env, { machine: 'imac', free_units: 4 })).cloud_off).toBe(false);
    await turnOff(env, Date.now());
    expect((await watcherCheckin(env, { machine: 'imac', free_units: 4 })).cloud_off).toBe(true);
  });

  it('skips the roadmap routine and the canary wakes', async () => {
    const env = testEnv({ ...FIRE, ROADMAP_FIRE_URL: 'https://api.test/roadmap', ROADMAP_FIRE_TOKEN: 'roadmap-secret', ROADMAP_ARTIFACT_URL: 'https://artifact.test/roadmap' } as never);
    const t0 = Date.parse('2026-11-21T10:00:00Z');
    const { urls, fetcher } = recorder();
    await turnOff(env, t0);
    expect(await fireRoadmapSync(env, t0, fetcher)).toBe('grace');
    expect(await fireRoadmapSync(env, t0 + GRACE_MS, fetcher)).toBe('off');
    expect(urls).toEqual([]);
    const woken: string[] = [];
    await expect(startCanary(env, 'door', t0, async (t) => { woken.push(t.name); return { ok: true }; })).rejects.toThrow(/RT-1312/);
    expect(woken).toEqual([]);
    await setCloudDispatch(ctxOf(env, OWNER), { off: false }, t0);
    expect(await fireRoadmapSync(env, t0 + GRACE_MS, fetcher)).toBe('fired');
  });
});
