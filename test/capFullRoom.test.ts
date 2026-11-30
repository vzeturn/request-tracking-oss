import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '../src/env';
import { capHold, capHoldText, CAP_FULL_KEY, roundIdleReason } from '../src/services/capFullReason';
import { dispatchNext, liveSessions, wakeQueue } from '../src/services/cloudDispatch';
import { DispatchCoordinator, LAST_FIRE_KEY, runEvent, wakeOne, type LastFire } from '../src/services/dispatchCoordinator';
import type { DispatchEvent } from '../src/services/eventBus';
import { loadSkips, recordSkips, skipDetail } from '../src/services/dispatchSkips';
import { createRequest } from '../src/services/requests';
import { setSetting } from '../src/services/settings';
import { DECISIONS_KEY, type WakeDecision } from '../src/services/wakeDecisionLog';
import { FEATURE, OWNER, approveIfPending, ctxOf, testEnv } from './d1';

/**
 * RT-1547: due scheduled work was skipped as cap_full with 4 cloud sessions counted of 22. A full round recorded every
 * queued request as a wake still starting, so for the cron's gap each queued project counted as a starting session
 * against the account's cap (and the event for a queued project was dropped as `recent_fire`).
 */

const LIVE = 4;
const QUEUED = 18;

afterEach(() => vi.restoreAllMocks());

function quiet() {
  vi.spyOn(console, 'info').mockImplementation(() => undefined);
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
}

async function addProject(env: Env, id: string): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO projects (id, name, org, description, repo_path, active, sort, created_at, github)
     VALUES (?, ?, 'sr', '', '', 1, 10, '2026-11-01T00:00:00.000Z', ?) ON CONFLICT(id) DO NOTHING`,
  ).bind(id, id, `example-org/${id}`).run();
}

async function approvedIn(env: Env, project: string): Promise<number> {
  const made = await createRequest(ctxOf(env, OWNER), { ...FEATURE, project_id: project, title: `Việc của ${project}` });
  await approveIfPending(ctxOf(env, OWNER), made.id);
  return made.id;
}

/**
 * Two accounts, 22 seats in all (account 1: 20 of its own, account 3: a Pro overflow with 2), LIVE sessions working and
 * QUEUED due scheduled requests, each in a project of its own.
 */
async function setup(now: number) {
  const env = testEnv({
    FILE_LINK_SECRET: 'test-secret', CLOUD_DISPATCH_TOKEN: 'dispatch-secret',
    ROUTINE_FIRE_URL: 'https://api.test/fire', ROUTINE_FIRE_TOKEN: 'fire-secret', ROUTINE_SESSIONS: '20',
    ROUTINE_FIRE_URL_3: 'https://api.test/fire3', ROUTINE_FIRE_TOKEN_3: 'fire-secret-3',
  } as never);
  await setSetting(env, 'dispatch_tuning', '{"min_queue_to_wake":1}', '2026-01-01T00:00:00Z');
  for (let i = 0; i < LIVE; i++) {
    await addProject(env, `live-${i}`);
    await approvedIn(env, `live-${i}`);
    expect(await dispatchNext(env, () => undefined, now, `live-${i}`)).toMatchObject({ state: 'work' });
  }
  const due: number[] = [];
  for (let i = 0; i < QUEUED; i++) {
    await addProject(env, `due-${i}`);
    const id = await approvedIn(env, `due-${i}`);
    await env.DB.prepare(`UPDATE requests SET status = 'in_progress', waiting_on = 'scheduled', waiting_until = ?, waiting_note = 'Chờ build', claimed_by = '' WHERE id = ?`)
      .bind(new Date(now - 30 * 60_000).toISOString(), id).run();
    due.push(id);
  }
  let fires = 0;
  const fetcher = (async () => { fires += 1; return new Response('{"type":"routine_fire"}', { status: 200 }); }) as unknown as typeof fetch;
  return { env, due, fetcher, fires: () => fires };
}

async function lastDecision(env: Env): Promise<WakeDecision> {
  const row = await env.DB.prepare('SELECT value FROM settings WHERE key = ?').bind(DECISIONS_KEY).first<{ value: string }>();
  return (JSON.parse(row?.value ?? '[]') as WakeDecision[])[0]!;
}

function fakeStorage() {
  const store = new Map<string, unknown>();
  return {
    store,
    storage: {
      async get(key: string) { return store.get(key); },
      async put(key: string, value: unknown) { store.set(key, structuredClone(value)); },
      async delete(key: string | string[]) { for (const k of Array.isArray(key) ? key : [key]) store.delete(k); return true; },
      async list({ prefix = '' }: { prefix?: string } = {}) { return new Map([...store].filter(([k]) => k.startsWith(prefix))); },
    },
    acceptWebSocket() {},
    getWebSockets() { return []; },
  };
}

describe('cap_full with 4 sessions of 22 (RT-1547)', () => {
  it('a round records only the requests it woke as starting, so an event for other due work still wakes', async () => {
    quiet();
    const t0 = Date.now();
    const { env, due, fetcher, fires } = await setup(t0);
    expect(await liveSessions(env, t0)).toBe(LIVE);
    expect((await wakeQueue(env, t0)).length).toBe(QUEUED);
    let clock = t0;
    const state = fakeStorage();
    const coordinator = new DispatchCoordinator(state as unknown as DurableObjectState, env, { fetcher, now: () => clock });
    (env as { DISPATCH?: unknown }).DISPATCH = { idFromName: (n: string) => n, get: () => ({ fetch: (url: string, init?: RequestInit) => coordinator.fetch(new Request(url, init)) }) };
    const event = (id: number, at: string): DispatchEvent => ({ v: 1, kind: 'approved', request_id: id, at });
    expect(await runEvent(env, event(due[0]!, '2026-11-28T03:00:00.000Z'))).toBe('fired');
    const woke = fires();
    expect(woke).toBeGreaterThan(0);
    expect(woke).toBeLessThan(QUEUED);
    const log = state.store.get(LAST_FIRE_KEY) as LastFire;
    expect(log.woken).toHaveLength(woke); // not every queued request
    const left = due.find((id) => !log.woken.some((w) => w.id === id))!;
    clock = t0 + 60_000; // inside the cron's gap
    expect(await runEvent(env, event(left, '2026-11-28T03:01:00.000Z'))).toBe('woke_one');
    expect(fires()).toBe(woke + 1);
    // Account 1 (20 seats) counts 4 live + the round's own wakes starting, not every queued project.
    expect((await lastDecision(env)).accounts.find((a) => a.account === 'account-1')?.excluded).not.toBe('cap_full');
  });

  it('wakeOne takes due scheduled work at 4 of 22 with one wake starting, and says what it counted when the cap is held', async () => {
    quiet();
    const now = Date.now();
    const { env, due, fetcher } = await setup(now);
    const projectOf = (i: number) => ({ id: due[i]!, project: `due-${i}`, org: 'sr', at: now - 60_000 });
    expect(await wakeOne(env, now, 'sr', [projectOf(0)], fetcher, 'due-5', due[5])).toBe('fired');
    // The old record (every queued project counted as starting): 4 + 17 of 22 seats leaves room, yet each account's cap reads full.
    const old = Array.from({ length: QUEUED - 1 }, (_, i) => projectOf(i + 1));
    expect(await wakeOne(env, now + 1, 'sr', old, fetcher, 'due-0', due[0])).toBe('idle');
    const accounts = (await lastDecision(env)).accounts;
    expect(accounts.find((a) => a.account === 'account-1'))
      .toMatchObject({ excluded: 'cap_full', cap: 'account-1: đang tính 4 phiên cloud của mọi tài khoản + 17 đang khởi động, trần 20 (ROUTINE_SESSIONS)' });
    expect(accounts.find((a) => a.account === 'account-3'))
      .toMatchObject({ excluded: 'cap_full', cap: 'account-3: đang tính 0 phiên của riêng tài khoản + 17 đang khởi động, trần 2 (plan_capacity.pro)' });
  });
});

describe('cap_full reason text (RT-1547)', () => {
  const env = testEnv();
  it('names the counted sessions, the cap and where the cap comes from', () => {
    const pro = { name: 'account-3' as const, plan: 'pro' as const, sessions: 2 };
    expect(capHoldText(capHold(env, pro, null, Date.now(), 2))).toBe('account-3: đang tính 2 phiên của riêng tài khoản, trần 2 (plan_capacity.pro)');
    const own = testEnv({ ROUTINE_SESSIONS_2: '4' } as never);
    expect(capHoldText(capHold(own, { name: 'account-2', plan: 'max', sessions: 4 }, ['sr'], Date.now(), 4, 1)))
      .toBe('account-2: đang tính 4 phiên trong làn của tài khoản + 1 đang khởi động, trần 4 (ROUTINE_SESSIONS_2)');
  });

  it('a round is cap_full only when every account with queued work is at its cap', () => {
    const flags = { room: 18, belowThreshold: false, skippedNoWork: false };
    const pro = { account: 'account-3', score: null, queue: 5, excluded: 'cap_full' };
    expect(roundIdleReason([pro, { account: 'account-4', score: null, queue: 5, excluded: 'no_slots' }], flags)).toBe('no_slots');
    expect(roundIdleReason([pro, { account: 'account-4', score: null, queue: 0 }], flags)).toBe('cap_full');
    expect(roundIdleReason([pro], { ...flags, room: 0 })).toBe('no_room');
  });

  it('the due-and-untaken finding states the held cap', async () => {
    const e = testEnv();
    const now = Date.now();
    await setSetting(e, CAP_FULL_KEY, JSON.stringify({ at: new Date(now).toISOString(), note: 'account-3: đang tính 2 phiên của riêng tài khoản, trần 2 (plan_capacity.pro)' }), new Date(now).toISOString());
    await e.DB.prepare("UPDATE projects SET github = 'example-org/acme-pad-order' WHERE id = 'pad-order'").run();
    const made = await createRequest(ctxOf(e, OWNER), FEATURE);
    await recordSkips(e, [{ id: made.id, reason: 'cap_full' }], now);
    const { skips, lastRound } = await loadSkips(e, now);
    expect(skipDetail(skips.get(made.id), lastRound)).toContain('cap_full (tài khoản đã đủ số phiên trong khi hàng chờ còn việc; account-3: đang tính 2 phiên của riêng tài khoản, trần 2 (plan_capacity.pro))');
  });
});
