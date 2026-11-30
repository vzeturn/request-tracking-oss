import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '../src/env';
import { handleDispatch } from '../src/mcp/dispatch';
import { dispatchNext, FIRE_GAP_MS } from '../src/services/cloudDispatch';
import { keepWaiting, WAIT_POLL_SECONDS } from '../src/services/cloudWaiters';
import {
  DispatchCoordinator, HELD_WAIT_SECONDS, RUNNING_LEASE_MS, SINGLE_WAKE_HOLD_MS, fireScheduled, holdForWork, runEvent, type CoordinatorDeps,
} from '../src/services/dispatchCoordinator';
import type { DispatchEvent } from '../src/services/eventBus';
import { getSetting } from '../src/services/settings';
import { createRequest } from '../src/services/requests';
import { act } from '../src/services/workflow';
import { FEATURE, OWNER, PARTNER, ctxOf, testEnv , approveIfPending } from './d1';

/** RT-0522 / ADR 0097: the coordinator runs each dispatch step once, serialised with the cron, and wakes waiting sessions. */

class FakeSocket {
  sent: string[] = [];
  closed = false;
  private listeners = new Map<string, Array<() => void>>();
  send(data: string) { this.sent.push(data); }
  accept() {}
  close() { this.closed = true; }
  addEventListener(type: string, fn: () => void) { this.listeners.set(type, [...(this.listeners.get(type) ?? []), fn]); }
  emit(type: string) { for (const fn of this.listeners.get(type) ?? []) fn(); }
}

function fakeState() {
  const store = new Map<string, unknown>();
  const sockets: Array<{ socket: FakeSocket; tags: string[] }> = [];
  const state = {
    store,
    sockets,
    storage: {
      async get(key: string) { return store.get(key); },
      async put(key: string, value: unknown) { store.set(key, structuredClone(value)); },
      async delete(key: string | string[]) { for (const k of Array.isArray(key) ? key : [key]) store.delete(k); return true; },
      async list({ prefix = '' }: { prefix?: string } = {}) { return new Map([...store].filter(([k]) => k.startsWith(prefix))); },
    },
    acceptWebSocket(socket: FakeSocket, tags: string[]) { sockets.push({ socket, tags }); },
    getWebSockets(tag: string) { return sockets.filter((s) => s.tags.includes(tag)).map((s) => s.socket); },
  };
  return state;
}

/** A namespace whose stub calls one in-process coordinator, as the Workers runtime would. */
function bind(env: Env, deps: CoordinatorDeps = {}) {
  const state = fakeState();
  const coordinator = new DispatchCoordinator(state as unknown as DurableObjectState, env, deps);
  const namespace = {
    idFromName: (name: string) => name,
    get: () => ({ fetch: (url: string, init?: RequestInit) => coordinator.fetch(new Request(url, init)) }),
  };
  (env as { DISPATCH?: unknown }).DISPATCH = namespace;
  return { state, coordinator };
}

/** Cloud dispatch configured with one routine; pad-order has a GitHub repo and one approved request. */
async function setup() {
  const env = testEnv({
    FILE_LINK_SECRET: 'test-secret', CLOUD_DISPATCH_TOKEN: 'dispatch-secret',
    ROUTINE_FIRE_URL: 'https://api.test/fire', ROUTINE_FIRE_TOKEN: 'fire-secret',
  } as never);
  await env.DB.prepare("INSERT INTO settings (key, value, updated_at) VALUES ('dispatch_tuning', '{\"min_queue_to_wake\":1}', '2026-01-01T00:00:00Z')").run(); // RT-1044: one request wakes
  await env.DB.prepare("UPDATE projects SET github = 'example-org/acme-pad-order' WHERE id = 'pad-order'").run();
  const made = await createRequest(ctxOf(env, PARTNER), FEATURE);
  await approveIfPending(ctxOf(env, OWNER), made.id);
  let fires = 0;
  const fetcher = (async () => { fires += 1; return new Response('{"type":"routine_fire"}', { status: 200 }); }) as unknown as typeof fetch;
  return { env, id: made.id, fetcher, fires: () => fires };
}

/** A project with a GitHub repo, so the cloud may take its requests (an existing id only gets the repo). */
async function addProject(env: Env, id: string, org = 'sr') {
  await env.DB.prepare(
    `INSERT INTO projects (id, name, org, description, repo_path, active, sort, created_at) VALUES (?, ?, ?, '', '', 1, 10, '2026-11-01T00:00:00.000Z')
     ON CONFLICT(id) DO NOTHING`,
  ).bind(id, id, org).run();
  await env.DB.prepare('UPDATE projects SET github = ? WHERE id = ?').bind(`example-org/${id}`, id).run();
}

/** An approved request of the project, filed by the owner. */
async function approved(env: Env, project: string, title: string): Promise<number> {
  const made = await createRequest(ctxOf(env, OWNER), { ...FEATURE, project_id: project, title });
  await approveIfPending(ctxOf(env, OWNER), made.id);
  return made.id;
}

/** The cron's gap is running (a full round fired `ago` ms before `now`) but the coordinator kept no record of it. */
const gapRunning = (env: Env, now: number, ago = 60_000) => {
  const at = new Date(now - ago).toISOString();
  return env.DB.prepare("INSERT INTO settings (key, value, updated_at) VALUES ('standby_fired_at', ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").bind(at, at).run();
};

const eventOf = (id: number, at = '2026-11-21T03:00:00.000Z'): DispatchEvent => ({ v: 1, kind: 'approved', request_id: id, at });

afterEach(() => vi.restoreAllMocks());

describe('DispatchCoordinator', () => {
  it('fires once for an event, ignores its redelivery, and the cron right after wakes nobody more', async () => {
    const { env, id, fetcher, fires } = await setup();
    bind(env, { fetcher });
    expect(await runEvent(env, eventOf(id))).toBe('fired');
    expect(fires()).toBe(1);
    expect(await runEvent(env, eventOf(id))).toBe('duplicate');
    // The cron's round goes through the same coordinator and sees the fire the event just made.
    expect(await fireScheduled(env, Date.now() + 30_000)).toBe('idle');
    expect(fires()).toBe(1);
  });

  it('runs an event and a cron fire one at a time, never both at once', async () => {
    const { env, id } = await setup();
    let running = 0;
    let overlap = false;
    const fire = async () => {
      running += 1;
      if (running > 1) overlap = true;
      await new Promise((resolve) => setTimeout(resolve, 5));
      running -= 1;
      return 'idle' as const;
    };
    bind(env, { fire });
    await Promise.all([runEvent(env, eventOf(id)), fireScheduled(env, Date.now()), fireScheduled(env, Date.now())]);
    expect(overlap).toBe(false);
  });

  it('inside the cron gap, an event for a request the last fire was for wakes nobody more', async () => {
    const { env, id, fetcher, fires } = await setup();
    const t0 = Date.now();
    let clock = t0;
    bind(env, { fetcher, now: () => clock });
    expect(await runEvent(env, eventOf(id))).toBe('fired');
    expect(fires()).toBe(1);
    // 90 s later the woken session has no pass yet; the owner answers something and a new event for it arrives.
    clock = t0 + 90_000;
    expect(await runEvent(env, eventOf(id, '2026-11-21T03:01:30.000Z'))).toBe('recent_fire');
    expect(fires()).toBe(1);
  });

  it('inside the cron gap, an event for another request wakes exactly one session and holds the cron for it', async () => {
    const { env, id, fetcher, fires } = await setup();
    const t0 = Date.now();
    let clock = t0;
    bind(env, { fetcher, now: () => clock });
    expect(await runEvent(env, eventOf(id))).toBe('fired');
    clock = t0 + 210_000; // 3.5 min: still inside the 4-minute gap
    await addProject(env, 'site-backup');
    const other = await createRequest(ctxOf(env, OWNER), { ...FEATURE, project_id: 'site-backup', title: 'Việc thứ hai, dự án khác' });
    await approveIfPending(ctxOf(env, OWNER), other.id);
    expect(await runEvent(env, eventOf(other.id))).toBe('woke_one');
    expect(fires()).toBe(2); // one wake for the new request, not a full round for both
    // The cron round right after the gap would count both requests again (no pass yet): it is held 2 min past the wake.
    expect(await fireScheduled(env, t0 + 250_000)).toBe('idle');
    expect(fires()).toBe(2);
    expect(Date.parse(await getSetting(env, 'standby_fired_at'))).toBe(t0 + 210_000 - FIRE_GAP_MS + SINGLE_WAKE_HOLD_MS);
  });

  it('wakes the session waiting on the project instead of firing a new one', async () => {
    const { env, id } = await setup();
    let fired = 0;
    const { state } = bind(env, { fire: async () => { fired += 1; return 'fired'; } });
    await keepWaiting(env, 'pad-order', 'account-1', Date.now());
    const parked = new FakeSocket();
    state.acceptWebSocket(parked, ['p:pad-order']);
    const other = new FakeSocket();
    state.acceptWebSocket(other, ['p:site-backup']);
    expect(await runEvent(env, eventOf(id))).toBe('waiter_woken');
    expect(parked.sent).toEqual(['wake']);
    expect(other.sent).toEqual([]);
    expect(fired).toBe(0);
  });

  it('does nothing for a request a session already took', async () => {
    const { env, id } = await setup();
    let fired = 0;
    bind(env, { fire: async () => { fired += 1; return 'fired'; } });
    expect(await dispatchNext(env, () => undefined)).toMatchObject({ state: 'work' });
    expect(await runEvent(env, eventOf(id))).toBe('not_ready');
    expect(fired).toBe(0);
  });

  it('releases its reservation when the step fails, so the retry runs, and reclaims an abandoned one', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { env, id } = await setup();
    let calls = 0;
    const now = Date.now();
    const { state } = bind(env, { now: () => now, fire: async () => { calls += 1; if (calls === 1) throw new Error('routine down'); return 'fired'; } });
    await expect(runEvent(env, eventOf(id))).rejects.toThrow(/500/);
    expect(await runEvent(env, eventOf(id))).toBe('fired');
    expect(calls).toBe(2);
    // An instance that died mid-step left 'running'; past the lease the event runs again.
    const key = `ev:${id}:approved:2026-11-21T04:00:00.000Z`;
    await state.storage.put(key, { state: 'running', at: now - RUNNING_LEASE_MS - 1 });
    await env.DB.prepare("UPDATE settings SET value = '' WHERE key = 'standby_fired_at'").run();
    expect(await runEvent(env, eventOf(id, '2026-11-21T04:00:00.000Z'))).toBe('fired');
    await state.storage.put(`ev:${id}:approved:2026-11-21T05:00:00.000Z`, { state: 'running', at: now - 1000 });
    expect(await runEvent(env, eventOf(id, '2026-11-21T05:00:00.000Z'))).toBe('duplicate');
  });

  it('five approvals in one project inside the gap wake one session, not five', async () => {
    const { env, id, fetcher, fires } = await setup();
    const t0 = Date.now();
    let clock = t0;
    bind(env, { fetcher, now: () => clock });
    await gapRunning(env, t0);
    const ids = [id];
    for (let i = 1; i < 5; i++) ids.push(await approved(env, 'pad-order', `Việc gấp số ${i}`));
    const outcomes: string[] = [];
    for (const [i, request] of ids.entries()) {
      clock = t0 + i * 30_000;
      outcomes.push(await runEvent(env, eventOf(request)));
    }
    expect(outcomes).toEqual(['woke_one', 'recent_fire', 'recent_fire', 'recent_fire', 'recent_fire']);
    expect(fires()).toBe(1);
  });

  it('wakes nobody for an account at its session cap, counting sessions still starting', async () => {
    const { env, fetcher, fires } = await setup();
    (env as { ROUTINE_PLAN?: string }).ROUTINE_PLAN = 'pro'; // 2 sessions
    const t0 = Date.now();
    bind(env, { fetcher, now: () => t0 });
    expect(await dispatchNext(env, () => undefined, t0)).toMatchObject({ state: 'work' }); // one live session
    await gapRunning(env, t0);
    await addProject(env, 'site-backup');
    await addProject(env, 'p3');
    await addProject(env, 'p4');
    // The second slot goes to one more project; it is still starting (no pass) when the next event comes.
    expect(await runEvent(env, eventOf(await approved(env, 'site-backup', 'Việc dự án hai')))).toBe('woke_one');
    expect(await runEvent(env, eventOf(await approved(env, 'p3', 'Việc dự án ba')))).toBe('no_room');
    expect(fires()).toBe(1);
    // Two live sessions and nothing starting: still full.
    expect(await dispatchNext(env, () => undefined, t0, 'site-backup')).toMatchObject({ state: 'work' });
    const { state } = bind(env, { fetcher, now: () => t0 + 1_000 }); // a fresh coordinator: no starting sessions known
    expect(state.store.size).toBe(0);
    expect(await runEvent(env, eventOf(await approved(env, 'p4', 'Việc dự án bốn')))).toBe('no_room');
    expect(fires()).toBe(1);
  });

  it('defers the cron for single wakes at most one gap past the last full round', async () => {
    const { env, id, fetcher, fires } = await setup();
    const t0 = Date.now();
    let clock = t0;
    bind(env, { fetcher, now: () => clock });
    expect(await runEvent(env, eventOf(id))).toBe('fired'); // full round at t0
    const fired = async () => Date.parse(await getSetting(env, 'standby_fired_at'));
    const steps: Array<[string, number, number]> = [
      // [project, event time, expected standby_fired_at]: each wake holds the cron 2 min, capped at t0 + 4 min.
      ['site-backup', 210_000, 90_000],
      ['p3', 324_000, 204_000],
      ['p4', 438_000, FIRE_GAP_MS],
    ];
    for (const [project, at, expected] of steps) {
      await addProject(env, project);
      clock = t0 + at;
      expect(await runEvent(env, eventOf(await approved(env, project, `Việc của ${project}`)))).toBe('woke_one');
      expect(await fired()).toBe(t0 + expected);
    }
    expect(fires()).toBe(4);
    // At t0 + 8 min the gap from the capped value has passed: the cron runs its full round.
    expect(await fireScheduled(env, t0 + 2 * FIRE_GAP_MS)).toBe('fired');
  });

  it('falls back to a direct fire when the coordinator is bound but unreachable', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const env = testEnv({ DISPATCH: { idFromName: (n: string) => n, get: () => ({ fetch: async () => { throw new Error('DO unreachable'); } }) } } as never);
    let direct = 0;
    expect(await fireScheduled(env, Date.now(), async () => { direct += 1; return 'fired'; })).toBe('fired');
    expect(direct).toBe(1);
    const logged = errors.mock.calls.map((c) => JSON.parse(String(c[0])) as Record<string, unknown>);
    expect(logged).toContainEqual(expect.objectContaining({ event: 'dispatch_coordinator_unreachable', error: expect.stringContaining('DO unreachable') }));
  });

  it('answers a close it may not echo (1005, 1006, 1015) with a normal closure', () => {
    const { coordinator } = bind(testEnv());
    const codes: number[] = [];
    const socket = { close: (code: number) => { codes.push(code); } } as unknown as WebSocket;
    for (const code of [1005, 1006, 1015, 1000, 4000]) coordinator.webSocketClose(socket, code);
    expect(codes).toEqual([1000, 1000, 1000, 1000, 4000]);
  });

  it('releases the next park at once when an event found the waiter between two asks', async () => {
    const { env, id } = await setup();
    const t0 = Date.now();
    let fired = 0;
    bind(env, { now: () => t0, fire: async () => { fired += 1; return 'fired'; } });
    await keepWaiting(env, 'pad-order', 'account-1', t0);
    expect(await runEvent(env, eventOf(id))).toBe('waiter_polls'); // no socket parked at that moment
    expect(fired).toBe(0);
    expect(await holdForWork(env, 'pad-order', 5_000, t0 - 1_000)).toBe('woken'); // the ask began before the event
    // An ask that began after the event parks as usual (node has no WebSocketPair, so the park itself fails here).
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(await holdForWork(env, 'pad-order', 10, t0 + 1_000)).not.toBe('woken');
  });

  it('fires the cron directly when no coordinator is bound', async () => {
    const { env, fetcher, fires } = await setup();
    vi.stubGlobal('fetch', fetcher);
    try {
      expect(await fireScheduled(env, Date.now())).toBe('fired');
      expect(fires()).toBe(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('holdForWork', () => {
  const socketNamespace = (socket: FakeSocket) => ({
    idFromName: (name: string) => name,
    get: () => ({ fetch: async () => ({ status: 101, webSocket: socket }) }),
  });

  it('is unavailable without the binding', async () => {
    expect(await holdForWork(testEnv(), 'pad-order', 10)).toBe('unavailable');
  });

  it('returns at once when the project is woken, and times out otherwise', async () => {
    const socket = new FakeSocket();
    const env = testEnv({ DISPATCH: socketNamespace(socket) } as never);
    const held = holdForWork(env, 'pad-order', 5_000);
    await new Promise((resolve) => setTimeout(resolve, 0));
    socket.emit('message');
    expect(await held).toBe('woken');
    expect(socket.closed).toBe(true);
    expect(await holdForWork(testEnv({ DISPATCH: socketNamespace(new FakeSocket()) } as never), 'pad-order', 5)).toBe('timeout');
  });

  it('treats a dropped socket as unavailable, so a failing coordinator cannot make sessions spin', async () => {
    const socket = new FakeSocket();
    const held = holdForWork(testEnv({ DISPATCH: socketNamespace(socket) } as never), 'pad-order', 5_000);
    await new Promise((resolve) => setTimeout(resolve, 0));
    socket.emit('close');
    expect(await held).toBe('unavailable');
  });
});

describe('/mcp/dispatch with wait', () => {
  const ask = (env: Env) => handleDispatch(env, new Request('https://rt.test/mcp/dispatch', {
    method: 'POST', headers: { Authorization: 'Bearer dispatch-secret' }, body: JSON.stringify({ project_id: 'pad-order', wait: true }),
  }), () => undefined);

  it('hands a request approved during the hold to the waiting session at once', async () => {
    const env = testEnv({ FILE_LINK_SECRET: 'test-secret', CLOUD_DISPATCH_TOKEN: 'dispatch-secret' } as never);
    await env.DB.prepare("UPDATE projects SET github = 'example-org/acme-pad-order' WHERE id = 'pad-order'").run();
    const socket = new FakeSocket();
    (env as { DISPATCH?: unknown }).DISPATCH = {
      idFromName: (name: string) => name,
      get: () => ({ fetch: async () => ({ status: 101, webSocket: socket }) }),
    };
    const pending = ask(env);
    await new Promise((resolve) => setTimeout(resolve, 20)); // the ask is idle and parked
    const made = await createRequest(ctxOf(env, PARTNER), FEATURE);
    await approveIfPending(ctxOf(env, OWNER), made.id);
    socket.emit('message'); // what the coordinator does for the approved event
    const answer = await (await pending).json() as { state: string; code?: string; wait_seconds?: number };
    expect(answer).toMatchObject({ state: 'work', code: `RT-${String(made.id).padStart(4, '0')}` });
    expect(answer.wait_seconds).toBeUndefined();
  });

  it('asks the session back after HELD_WAIT_SECONDS when the hold ends with nothing, and keeps the poll without a coordinator', async () => {
    const env = testEnv({ FILE_LINK_SECRET: 'test-secret', CLOUD_DISPATCH_TOKEN: 'dispatch-secret' } as never);
    expect(await (await ask(env)).json()).toMatchObject({ state: 'idle', wait_seconds: WAIT_POLL_SECONDS });
    const socket = new FakeSocket();
    (env as { DISPATCH?: unknown }).DISPATCH = {
      idFromName: (name: string) => name,
      get: () => ({ fetch: async () => { setTimeout(() => socket.emit('message'), 5); return { status: 101, webSocket: socket }; } }),
    };
    // Woken, but the work went elsewhere: still idle, and back almost at once.
    expect(await (await ask(env)).json()).toMatchObject({ state: 'idle', wait_seconds: HELD_WAIT_SECONDS });
  });
});
