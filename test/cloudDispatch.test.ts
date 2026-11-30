import { describe, expect, it, vi } from 'vitest';
import { createRequest, getRequest } from '../src/services/requests';
import { act } from '../src/services/workflow';
import { candidates, ACCOUNT_COOLDOWN_MS, CLOUD_GRACE_MS, dispatchNext, PLAN_CAPACITY, planOf, fireStandby, fireTargets, FIRE_GAP_MS, MAX_CLOUD_SESSIONS, NOT_DISPATCHABLE_LOG_MS, OVERDUE_ALERT_MS, reportOverdue, SESSIONS_PER_PROJECT, keepCloudClaim } from '../src/services/cloudDispatch';
import { STALL_MINUTES } from '../src/services/cloudBrief';
import { claimWork, watcherCheckin } from '../src/services/fleet';
import { handleDispatch } from '../src/mcp/dispatch';
import { keepWaiting, liveWaiters, WAIT_IDLE_MS, WAIT_POLL_SECONDS } from '../src/services/cloudWaiters';
import { handleCloudMcp } from '../src/mcp/cloud';
import { FEATURE, OWNER, PARTNER, ctxOf, testEnv , approveIfPending } from './d1';

/** RT-0253 / ADR 0045, cloud-first since RT-0281: the hub hands requests to the cloud routine even while a watcher is online. */
async function setup() {
  const env = testEnv({
    FILE_LINK_SECRET: 'test-secret', CLOUD_DISPATCH_TOKEN: 'dispatch-secret',
    OPS_VAULT_KEY: btoa(String.fromCharCode(...new Uint8Array(32).fill(7))),
  } as never);
  await env.DB.prepare("INSERT INTO settings (key, value, updated_at) VALUES ('dispatch_tuning', '{\"min_queue_to_wake\":1}', '2026-01-01T00:00:00Z')").run(); // RT-1044: one request wakes
  await env.DB.prepare("UPDATE projects SET github = 'example-org/acme-pad-order' WHERE id = 'pad-order'").run();
  const low = await createRequest(ctxOf(env, PARTNER), { ...FEATURE, priority: 'low', title: 'Việc ưu tiên thấp của đối tác' });
  const high = await createRequest(ctxOf(env, PARTNER), FEATURE);
  await approveIfPending(ctxOf(env, OWNER), low.id);
  await approveIfPending(ctxOf(env, OWNER), high.id);
  return { env, low: low.id, high: high.id };
}

const none = () => undefined;
const post = (env: ReturnType<typeof testEnv>, token: string) =>
  handleDispatch(env, new Request('https://rt.test/mcp/dispatch', { method: 'POST', headers: { Authorization: `Bearer ${token}` } }), none);

describe('standby dispatch', () => {
  it('works the preferred projects of an account first among ordinary work (account config prefer, owner 2026-11-30)', async () => {
    const { env, low, high } = await setup();
    await env.DB.prepare("UPDATE projects SET github = 'example-org/site-backup' WHERE id = 'site-backup'").run();
    const other = await createRequest(ctxOf(env, OWNER), { ...FEATURE, project_id: 'site-backup', priority: 'urgent', title: 'Việc gấp của dự án khác' });
    await approveIfPending(ctxOf(env, OWNER), other.id);
    const ids = async (prefer?: string[]) => (await candidates(env, Date.now(), undefined, { orgs: null, projects: null, skip: [], prefer })).map((c) => c.id);
    expect((await ids())[0]).toBe(other.id);
    expect((await ids(['pad-order'])).slice(0, 2)).toEqual([high, low]);
    expect((await ids(['pad-order'])).includes(other.id)).toBe(true); // idle PadOrder: the others still run
  });

  it('works while a watcher machine checks in, and refuses the machine what the cloud can do', async () => {
    const { env, high, low } = await setup();
    await watcherCheckin(env, { machine: 'imac', free_units: 5 });
    expect(await claimWork(env, { machine: 'imac', id: low })).toMatchObject({ claimed: false, reason: expect.stringContaining('cloud') });
    expect(await dispatchNext(env, none)).toMatchObject({ state: 'work', code: `RT-${String(high).padStart(4, '0')}` });
    // A project without a GitHub repo, work the cloud parked as [cần iMac], or work it left untouched stays the machine's.
    await env.DB.prepare("UPDATE requests SET waiting_note = '[cần iMac] cần thiết bị' WHERE id = ?").bind(low).run();
    expect(await claimWork(env, { machine: 'imac', id: low })).toMatchObject({ claimed: true });
    await env.DB.prepare("UPDATE requests SET waiting_note = '', claimed_by = '' WHERE id = ?").bind(low).run();
    expect(await claimWork(env, { machine: 'imac', id: low }, Date.now() + CLOUD_GRACE_MS + 60_000)).toMatchObject({ claimed: true });
    await env.DB.prepare("UPDATE requests SET claimed_by = '' WHERE id = ?").bind(low).run();
    // Untouched past the grace but queued behind a sibling the project's live cloud session works: still the cloud's.
    const late = Date.now() + CLOUD_GRACE_MS + 60_000;
    await env.DB.prepare('UPDATE cloud_passes SET last_seen_at = ? WHERE request_id = ?').bind(new Date(late).toISOString(), high).run();
    expect(await claimWork(env, { machine: 'imac', id: low }, late)).toMatchObject({ claimed: false, reason: expect.stringContaining('cloud') });
    await env.DB.prepare('UPDATE cloud_passes SET revoked = 1 WHERE request_id = ?').bind(high).run();
    await env.DB.prepare("UPDATE projects SET github = '' WHERE id = 'pad-order'").run();
    expect(await claimWork(env, { machine: 'imac', id: low })).toMatchObject({ claimed: true });
  });

  it('takes an answered request at once, though the session that parked it still holds the claim (RT-0357)', async () => {
    const { env, high } = await setup();
    const start = Date.now();
    expect(await dispatchNext(env, none, start)).toMatchObject({ state: 'work', code: `RT-${String(high).padStart(4, '0')}` });
    // The session works, parks the request on the owner and ends; the owner answers seconds later.
    const parked = new Date(start + 60_000).toISOString();
    const answered = new Date(start + 65_000).toISOString();
    await env.DB.prepare('UPDATE cloud_passes SET last_seen_at = ? WHERE request_id = ?').bind(parked, high).run();
    await env.DB.prepare("UPDATE requests SET waiting_on = 'owner', waiting_until = '' WHERE id = ?").bind(high).run();
    const meanwhile = await dispatchNext(env, none, start + 62_000);
    expect(meanwhile).toMatchObject({ state: 'work' });
    expect((meanwhile as { code: string }).code).not.toBe(`RT-${String(high).padStart(4, '0')}`);
    await env.DB.prepare("UPDATE requests SET waiting_on = 'scheduled', waiting_until = ? WHERE id = ?").bind(answered, high).run();
    expect(await dispatchNext(env, none, start + 70_000)).toMatchObject({ state: 'work', code: `RT-${String(high).padStart(4, '0')}` });
    // Taken again: a fresh claim and a fresh pass, so the next round leaves it to the new session.
    expect(await dispatchNext(env, none, start + 75_000)).toMatchObject({ state: 'idle' });
  });

  it('hands the most urgent request to the cloud and claims it', async () => {
    const { env, high, low } = await setup();
    await watcherCheckin(env, { machine: 'imac', free_units: 5 });
    const later = Date.now() + 11 * 60_000;
    const first = await dispatchNext(env, none, later);
    expect(first.state).toBe('work');
    if (first.state !== 'work') return;
    expect(first.code).toBe(`RT-${String(high).padStart(4, '0')}`);
    expect(first.github).toBe('example-org/acme-pad-order');
    // The pass is read from the dispatch answer, never retyped from the brief (cloud 28/11: a stale copy answered 401).
    expect(first.brief).not.toContain(first.pass.token);
    expect(first.brief).toContain('/tmp/dispatch.json');
    expect(first.brief).toContain('handoff_note');
    // RT-0557: evidence per acceptance criterion, refused + allowed attempts for rights, no delivery while one is missing.
    expect(first.brief).toContain('Acceptance evidence (RT-0557)');
    expect(first.brief).toContain('ONE goal and ONE acceptance evidence');
    expect(first.brief).toContain('both a refused attempt and an allowed attempt');
    expect(first.brief).toContain('Pre-deliver check (lesson missing-verification-evidence, RT-0891)');
    const detail = await getRequest(ctxOf(env, OWNER), high);
    expect(detail.status).toBe('in_progress');
    expect(detail.waiting_on).toBe(''); // stored as scheduled, shown as being worked while the cloud holds it

    expect(first.project_id).toBe('pad-order');
    // Sessions of one project run in parallel (RT-0354): a new session takes the project's other request, then nothing is left.
    const second = await dispatchNext(env, none, later);
    expect(second).toMatchObject({ state: 'work', code: `RT-${String(low).padStart(4, '0')}` });
    expect(await dispatchNext(env, none, later)).toMatchObject({ state: 'idle' });
    expect(await dispatchNext(env, none, later, 'pad-order')).toMatchObject({ state: 'idle' });

    // The iMac comes back: its claim is refused while the cloud holds the request.
    const back = await claimWork(env, { machine: 'imac', id: high }, later + 60_000);
    expect(back).toMatchObject({ claimed: false, holder: 'cloud' });
  });

  it('gives two sessions woken together different requests of one project, up to the per-project cap', async () => {
    const { env } = await setup();
    const both = await Promise.all([dispatchNext(env, none), dispatchNext(env, none)]);
    expect(both.map((r) => r.state)).toEqual(['work', 'work']);
    expect(new Set(both.map((r) => (r.state === 'work' ? r.code : '')))).toHaveProperty('size', 2);
    for (let i = 0; i < SESSIONS_PER_PROJECT; i++) {
      const extra = await createRequest(ctxOf(env, PARTNER), { ...FEATURE, title: `Việc thêm số ${i + 1} của đối tác` });
      await approveIfPending(ctxOf(env, OWNER), extra.id);
    }
    const more = [];
    for (let i = 0; i < SESSIONS_PER_PROJECT; i++) more.push(await dispatchNext(env, none));
    expect(more.filter((r) => r.state === 'work')).toHaveLength(SESSIONS_PER_PROJECT - 2); // the project is full
  });

  it('leaves a project alone while another lane (iMac, hub) works one of its requests (ADR 0169)', async () => {
    const { env, high, low } = await setup();
    const until = new Date(Date.now() + 30 * 60_000).toISOString();
    await env.DB.prepare("UPDATE requests SET status = 'in_progress', claimed_by = 'imac', claim_until = ? WHERE id = ?").bind(until, low).run();
    expect(await dispatchNext(env, none)).toMatchObject({ state: 'idle' });
    await env.DB.prepare("UPDATE requests SET claim_until = ? WHERE id = ?").bind(new Date(Date.now() - 60_000).toISOString(), low).run();
    expect(await dispatchNext(env, none)).toMatchObject({ state: 'work' }); // the lease lapsed: the project is free again
    expect(high).toBeGreaterThan(0);
  });

  it('hands work in progress past an hour out first, oldest start first, even when its project is full', async () => {
    const { env, high, low } = await setup();
    const code = (id: number) => `RT-${String(id).padStart(4, '0')}`;
    await env.DB.prepare("UPDATE requests SET priority = 'urgent' WHERE id = ?").bind(high).run();
    const old = (mins: number) => new Date(Date.now() - mins * 60_000).toISOString();
    await env.DB.prepare("UPDATE requests SET status = 'in_progress', started_at = ? WHERE id = ?").bind(old(90), low).run();
    expect(await dispatchNext(env, none)).toMatchObject({ state: 'work', code: code(low) }); // before urgent new work
    // Fill the project, then age another request: it still gets a session past the cap.
    for (let i = 0; i < SESSIONS_PER_PROJECT; i++) {
      const extra = await createRequest(ctxOf(env, PARTNER), { ...FEATURE, title: `Việc thêm số ${i + 1} của đối tác` });
      await approveIfPending(ctxOf(env, OWNER), extra.id);
      await dispatchNext(env, none);
    }
    const late = await createRequest(ctxOf(env, PARTNER), { ...FEATURE, title: 'Việc làm dở từ lâu của đối tác' });
    await approveIfPending(ctxOf(env, OWNER), late.id);
    expect(await dispatchNext(env, none)).toMatchObject({ state: 'idle' });
    await env.DB.prepare("UPDATE requests SET status = 'in_progress', started_at = ? WHERE id = ?").bind(old(70), late.id).run();
    expect(await dispatchNext(env, none)).toMatchObject({ state: 'work', code: code(late.id) });
  });

  it('keeps the claim while the cloud session reports and leaves [cần iMac] work for the iMac', async () => {
    const { env, high } = await setup();
    const result = await dispatchNext(env, none);
    if (result.state !== 'work') throw new Error('expected work');
    // Past the lease the request would be free again; a call through the pass extends the claim.
    const before = await env.DB.prepare('SELECT claim_until FROM requests WHERE id = ?').bind(high).first<{ claim_until: string }>();
    expect(Date.parse(before!.claim_until)).toBeGreaterThan(Date.now() + STALL_MINUTES * 60_000 - 60_000);
    const reply = await handleCloudMcp(env, new Request('https://rt.test/mcp/cloud', {
      method: 'POST', headers: { Authorization: `Bearer ${result.pass.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'set_waiting', arguments: {
        id: result.code, waiting_on: 'scheduled', note: '[cần iMac] cần khóa ký trên iMac', resume_at: new Date(Date.now() + 60_000).toISOString(),
      } } }),
    }), none);
    expect(((await reply.json()) as { result: { isError?: boolean } }).result.isError).toBeUndefined();
    await env.DB.prepare("UPDATE requests SET claim_until = '' WHERE id = ?").bind(high).run();
    await env.DB.prepare('UPDATE cloud_passes SET revoked = 1 WHERE request_id = ?').bind(high).run();
    const next = await dispatchNext(env, none, Date.now() + 2 * 60_000);
    expect(next.state === 'work' && next.code).not.toBe(result.code);
  });

  it('releases the claim of a cloud session silent for STALL_MINUTES and logs the released session (RT-0560)', async () => {
    const { env, high } = await setup();
    const t0 = Date.now();
    const first = await dispatchNext(env, none, t0);
    if (first.state !== 'work') throw new Error('expected work');
    const row = await env.DB.prepare('SELECT claim_until, waiting_until FROM requests WHERE id = ?').bind(high).first<{ claim_until: string; waiting_until: string }>();
    // The claim lasts as long as the session's silence may, not a fixed two hours.
    expect(Date.parse(row!.claim_until)).toBeLessThanOrEqual(t0 + STALL_MINUTES * 60_000);
    expect(Date.parse(row!.waiting_until)).toBeLessThanOrEqual(t0 + STALL_MINUTES * 60_000);
    // A session that reports keeps it: a call at +20 min carries the claim past +31 min.
    await keepCloudClaim(env, high, t0 + 20 * 60_000);
    const kept = await dispatchNext(env, none, t0 + 31 * 60_000);
    expect(kept.state === 'work' ? kept.code : null).not.toBe(first.code);
    // Silent past STALL_MINUTES after its last call: the next session gets it, and the release is on record.
    const again = await dispatchNext(env, none, t0 + 52 * 60_000);
    expect(again.state === 'work' && again.code).toBe(first.code);
    const events = (await env.DB.prepare("SELECT detail FROM events WHERE request_id = ? AND kind = 'claim_released'").bind(high).all<{ detail: string }>()).results;
    expect(events).toHaveLength(1);
    expect(events[0]!.detail).toContain('im lặng');
  });

  it('extends only the dispatch schedule, for batch-less and self-parked requests alike, and logs no release on a normal resume (RT-0560)', async () => {
    const { env, high } = await setup();
    const t0 = Date.now();
    const first = await dispatchNext(env, none, t0);
    if (first.state !== 'work') throw new Error('expected work');
    // The session parks the request itself; a call later must not move that schedule.
    const own = new Date(t0 + 10 * 60_000).toISOString();
    await env.DB.prepare("UPDATE requests SET waiting_note = 'Chờ build xong', waiting_until = ? WHERE id = ?").bind(own, high).run();
    await keepCloudClaim(env, high, t0 + 5 * 60_000);
    const row = await env.DB.prepare('SELECT waiting_until FROM requests WHERE id = ?').bind(high).first<{ waiting_until: string }>();
    expect(row!.waiting_until).toBe(own);
    // Its own schedule falls due after the session's last call: the next session resumes it, no "silent" release on record.
    const again = await dispatchNext(env, none, t0 + 40 * 60_000);
    expect(again.state === 'work' && again.code).toBe(first.code);
    const released = await env.DB.prepare("SELECT COUNT(*) AS n FROM events WHERE request_id = ? AND kind = 'claim_released'").bind(high).first<{ n: number }>();
    expect(released?.n).toBe(0);
  });

  it('refuses a call without the routine token', async () => {
    const { env } = await setup();
    expect((await post(env, 'wrong')).status).toBe(401);
    expect((await post(testEnv(), 'dispatch-secret')).status).toBe(401);
    expect((await post(env, 'dispatch-secret')).status).toBe(200);
  });

  it('wakes one session per waiting project, online watcher or not, within the gap and the session cap', async () => {
    const { env } = await setup();
    await env.DB.prepare("UPDATE projects SET github = 'example-org/acme-spa-membership' WHERE id <> 'pad-order'").run();
    const other = await env.DB.prepare("SELECT id FROM projects WHERE id <> 'pad-order' AND active = 1 LIMIT 1").first<{ id: string }>();
    const extra = await createRequest(ctxOf(env, OWNER), { ...FEATURE, project_id: other!.id, title: 'Việc của dự án khác' });
    await approveIfPending(ctxOf(env, OWNER), extra.id);
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const fetcher = (async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return new Response('{"type":"routine_fire"}', { status: 200 });
    }) as unknown as typeof fetch;
    expect(await fireStandby(env, Date.now(), fetcher)).toBe('off');

    const on = { ...env, ROUTINE_FIRE_URL: 'https://api.test/fire', ROUTINE_FIRE_TOKEN: 'fire-secret' } as typeof env;
    await watcherCheckin(on, { machine: 'imac', free_units: 5 });
    const now = Date.now();
    expect(await fireStandby(on, now, fetcher)).toBe('fired');
    expect(calls).toHaveLength(3); // pad-order has two requests and free slots, the other project one
    const headers = calls[0].init.headers as Record<string, string>;
    expect(headers.Authorization).toBe('Bearer fire-secret');
    expect(headers['anthropic-beta']).toBe('experimental-cc-routine-2026-04-01');
    expect(await fireStandby(on, now + 60_000, fetcher)).toBe('idle'); // inside the gap

    // Every request has a session: nothing is left for a new one.
    for (let i = 0; i < 3; i++) await dispatchNext(on, none, now + 60_000);
    expect(await fireStandby(on, now + FIRE_GAP_MS + 60_000, fetcher)).toBe('idle');
    expect(calls).toHaveLength(3);
    expect(MAX_CLOUD_SESSIONS).toBeGreaterThanOrEqual(2);
  });

  /** MAX_CLOUD_SESSIONS requests granted to the cloud, one more approved; the fire endpoint answers 200 and counts calls. */
  async function fullHouse() {
    const { env } = await setup();
    const on = { ...env, ROUTINE_FIRE_URL: 'https://api.test/fire', ROUTINE_FIRE_TOKEN: 'fire-secret', ROUTINE_SESSIONS: String(MAX_CLOUD_SESSIONS) } as typeof env;
    const start = Date.now();
    const ids: number[] = [];
    for (let i = 0; i < MAX_CLOUD_SESSIONS; i++) {
      const made = await createRequest(ctxOf(on, OWNER), { ...FEATURE, title: `Việc số ${i}` });
      await approveIfPending(ctxOf(on, OWNER), made.id);
      ids.push(made.id);
    }
    await env.DB.prepare("UPDATE requests SET priority = 'urgent' WHERE id IN (" + ids.join(',') + ')').run();
    for (let i = 0; i < MAX_CLOUD_SESSIONS; i++) {
      expect(await dispatchNext(on, none, start, 'pad-order')).toMatchObject({ state: 'work' });
    }
    await env.DB.prepare("UPDATE projects SET github = 'example-org/acme-spa-membership' WHERE id <> 'pad-order'").run();
    const other = await env.DB.prepare("SELECT id FROM projects WHERE id <> 'pad-order' AND active = 1 LIMIT 1").first<{ id: string }>();
    const more = await createRequest(ctxOf(on, OWNER), { ...FEATURE, project_id: other!.id, title: 'Việc thứ bảy' });
    await approveIfPending(ctxOf(on, OWNER), more.id);
    let fired = 0;
    const fetcher = (async () => { fired += 1; return new Response('{}', { status: 200 }); }) as unknown as typeof fetch;
    return { on, ids, start, fetcher, fired: () => fired };
  }

  it('no longer counts a session that parked its request on the owner (RT-0360)', async () => {
    const { on, start, fetcher, fired } = await fullHouse();
    const later = start + 20 * 60_000;
    await on.DB.prepare("UPDATE requests SET waiting_on = 'owner', waiting_until = '' WHERE claimed_by = 'cloud'").run();
    await on.DB.prepare('UPDATE cloud_passes SET last_seen_at = ?').bind(new Date(later - 60_000).toISOString()).run();
    expect(await fireStandby(on, later, fetcher)).toBe('fired');
    expect(fired()).toBeGreaterThan(0);
  });

  it('still counts a session that resumed its request with a fresh pass (RT-0360)', async () => {
    const { on, start, fetcher, fired } = await fullHouse();
    const later = start + 20 * 60_000;
    await on.DB.prepare("UPDATE requests SET waiting_on = '', waiting_note = '', waiting_until = '' WHERE claimed_by = 'cloud'").run();
    await on.DB.prepare('UPDATE cloud_passes SET last_seen_at = ?').bind(new Date(later - 60_000).toISOString()).run();
    expect(await fireStandby(on, later, fetcher)).toBe('idle');
    expect(fired()).toBe(0);
  });

  it('still counts a request parked with the dispatch note and a fresh pass, so the cap holds (RT-0360)', async () => {
    const { on, start, fetcher, fired } = await fullHouse();
    const later = start + 20 * 60_000;
    await on.DB.prepare('UPDATE cloud_passes SET last_seen_at = ?').bind(new Date(later - 60_000).toISOString()).run();
    const info: string[] = [];
    const original = console.info;
    console.info = (line: string) => { info.push(line); };
    try {
      expect(await fireStandby(on, later, fetcher)).toBe('idle');
    } finally {
      console.info = original;
    }
    expect(fired()).toBe(0);
    expect(info.map((l) => JSON.parse(l))).toContainEqual({ event: 'standby_idle', live: MAX_CLOUD_SESSIONS, room: 0, slots: 1, reason: 'no_room' });
  });

  it('re-takes a due scheduled request whose session was last seen before it fell due, in one call (RT-0360)', async () => {
    const { env, high } = await setup();
    const start = Date.now();
    expect(await dispatchNext(env, none, start)).toMatchObject({ state: 'work', code: `RT-${String(high).padStart(4, '0')}` });
    // The session did its own schedule (a note of its own), was last seen, then the wake time came.
    const due = start + 10 * 60_000;
    await env.DB.prepare("UPDATE requests SET waiting_note = 'Kiểm lại sau khi build xong', waiting_until = ? WHERE id = ?")
      .bind(new Date(due).toISOString(), high).run();
    await env.DB.prepare('UPDATE cloud_passes SET last_seen_at = ? WHERE request_id = ?').bind(new Date(start + 60_000).toISOString(), high).run();
    const next = await dispatchNext(env, none, due + 60_000, 'pad-order');
    expect(next).toMatchObject({ state: 'work', code: `RT-${String(high).padStart(4, '0')}` });
  });

  it('reports a due request nobody took after the alert delay, and only that one (RT-0360)', async () => {
    const { env, high, low } = await setup();
    const now = Date.now();
    const park = (id: number, due: number, note: string, seen: number | null) =>
      env.DB.batch([
        env.DB.prepare("UPDATE requests SET status = 'in_progress', waiting_on = 'scheduled', waiting_until = ?, waiting_note = ?, claimed_by = 'cloud', claim_until = ? WHERE id = ?")
          .bind(new Date(due).toISOString(), note, new Date(now + 2 * 3600_000).toISOString(), id),
        env.DB.prepare('DELETE FROM cloud_passes WHERE request_id = ?').bind(id),
        ...(seen === null ? [] : [env.DB.prepare('INSERT INTO cloud_passes (request_id, session, expires_at, last_seen_at, created_at) VALUES (?, ?, ?, ?, ?)')
          .bind(id, 's', now + 2 * 3600_000, new Date(seen).toISOString(), new Date(seen).toISOString())]),
      ]);
    const third = await createRequest(ctxOf(env, PARTNER), { ...FEATURE, title: 'Việc thứ ba' });
    const fourth = await createRequest(ctxOf(env, PARTNER), { ...FEATURE, title: 'Việc thứ tư' });
    const minutes = (n: number) => now - n * 60_000;
    await park(high, minutes(11), 'Chờ build', minutes(30));
    await park(low, minutes(5), 'Chờ build', minutes(30));
    await park(third.id, minutes(11), '[cần iMac] cần thiết bị', null);
    await park(fourth.id, minutes(11), 'Chờ build', minutes(2));
    const fifth = await createRequest(ctxOf(env, PARTNER), { ...FEATURE, title: 'Việc thứ năm' });
    await park(fifth.id, minutes(11), 'Chờ build', null);
    await env.DB.prepare("UPDATE requests SET claimed_by = 'imac' WHERE id = ?").bind(fifth.id).run();
    const warned: string[] = [];
    const original = console.warn;
    console.warn = (line: string) => { warned.push(line); };
    let found;
    try {
      found = await reportOverdue(env, now);
    } finally {
      console.warn = original;
    }
    expect(OVERDUE_ALERT_MS).toBe(10 * 60_000);
    // The fifth one is held by a live machine lease: no longer hidden (RT-0392).
    expect(found.map((o) => o.request)).toEqual([`RT-${String(high).padStart(4, '0')}`, `RT-${String(fifth.id).padStart(4, '0')}`]);
    expect(found[0]).toMatchObject({ overdue_minutes: 11, holder: 'cloud', claim_live: true, reason: 'held_by_cloud', blocked_by: 'queue' });
    expect(found[1]).toMatchObject({ holder: 'imac', reason: 'held_by_machine' });
    expect(warned.map((l) => JSON.parse(l))).toEqual([
      expect.objectContaining({ event: 'due_not_taken', request: found[0].request, overdue_minutes: 11 }),
      expect.objectContaining({ event: 'due_not_taken', request: found[1].request, reason: 'held_by_machine' }),
    ]);
  });

  it('gives Acme work to account 1 and SR work to account 2, each by its own dispatch token (2026-11-21)', async () => {
    const { env } = await setup();
    const on = {
      ...env, ROUTINE_FIRE_URL: 'https://api.test/fire-1', ROUTINE_FIRE_TOKEN: 'one',
      ROUTINE_FIRE_URL_2: 'https://api.test/fire-2', ROUTINE_FIRE_TOKEN_2: 'two', CLOUD_DISPATCH_TOKEN_2: 'dispatch-two',
    } as typeof env;
    expect(fireTargets(on).map((t) => t.name)).toEqual(['account-1', 'account-2']);
    await on.DB.prepare("UPDATE projects SET github = 'example-org/site-backup' WHERE id = 'site-backup'").run();
    const sr = await createRequest(ctxOf(on, OWNER), { ...FEATURE, project_id: 'site-backup', title: 'Việc của SR' });
    await approveIfPending(ctxOf(on, OWNER), sr.id);
    const urls: string[] = [];
    const fetcher = (async (url: string) => { urls.push(url); return new Response('{}'); }) as unknown as typeof fetch;
    expect(await fireStandby(on, Date.now(), fetcher)).toBe('fired');
    // Two Acme requests wake account 1 twice; the one SR request wakes account 2 once.
    expect(urls.filter((u) => u.endsWith('fire-1')).length).toBe(2);
    expect(urls.filter((u) => u.endsWith('fire-2')).length).toBe(1);
    const second = await (await post(on, 'dispatch-two')).json() as { state: string; project_id?: string; code?: string };
    expect(second).toMatchObject({ state: 'work', code: `RT-${String(sr.id).padStart(4, '0')}` });
    const first = await (await post(on, 'dispatch-secret')).json() as { state: string; project_id?: string };
    expect(first).toMatchObject({ state: 'work', project_id: 'pad-order' });
    expect((await post(on, 'wrong')).status).toBe(401);
  });

  it('lets one account take every lane while the other is paused by its usage limit (2026-11-21)', async () => {
    const { env } = await setup();
    const on = {
      ...env, ROUTINE_FIRE_URL: 'https://api.test/fire-1', ROUTINE_FIRE_TOKEN: 'one',
      ROUTINE_FIRE_URL_2: 'https://api.test/fire-2', ROUTINE_FIRE_TOKEN_2: 'two', CLOUD_DISPATCH_TOKEN_2: 'dispatch-two',
    } as typeof env;
    const now = Date.now();
    await on.DB.prepare("INSERT INTO settings (key, value, updated_at) VALUES ('standby_cooldown_account-1', ?, ?)")
      .bind(new Date(now + ACCOUNT_COOLDOWN_MS).toISOString(), new Date(now).toISOString()).run();
    // Acme work, account 1 paused: account 2's token is handed it.
    const got = await (await post(on, 'dispatch-two')).json() as { state: string; project_id?: string };
    expect(got).toMatchObject({ state: 'work', project_id: 'pad-order' });
  });

  it('shares the wakes by plan: a Pro account gets its small quota (2026-11-21)', async () => {
    const { env } = await setup();
    const on = {
      ...env, ROUTINE_FIRE_URL: 'https://api.test/fire-1', ROUTINE_FIRE_TOKEN: 'one',
      ROUTINE_FIRE_URL_2: 'https://api.test/fire-2', ROUTINE_FIRE_TOKEN_2: 'two', ROUTINE_PLAN_2: 'Pro',
    } as typeof env;
    expect(fireTargets(on).map((t) => t.plan)).toEqual(['max', 'pro']);
    expect(planOf('ultra')).toBe('ultra');
    expect(planOf('')).toBe('max');
    await on.DB.prepare("UPDATE projects SET github = 'example-org/site-backup' WHERE id = 'site-backup'").run();
    for (let i = 0; i < 3; i++) {
      const made = await createRequest(ctxOf(on, OWNER), { ...FEATURE, project_id: 'site-backup', title: `Việc SR theo gói ${i}` });
      await approveIfPending(ctxOf(on, OWNER), made.id);
    }
    const urls: string[] = [];
    const fetcher = (async (url: string) => { urls.push(url); return new Response('{}'); }) as unknown as typeof fetch;
    expect(await fireStandby(on, Date.now(), fetcher)).toBe('fired');
    expect(urls.filter((u) => u.endsWith('fire-2')).length).toBe(PLAN_CAPACITY.pro.fires);
  });

  it('pauses an account that hit its usage limit for the following rounds (2026-11-21)', async () => {
    const { env } = await setup();
    const on = {
      ...env, ROUTINE_FIRE_URL: 'https://api.test/fire-1', ROUTINE_FIRE_TOKEN: 'one',
      ROUTINE_FIRE_URL_2: 'https://api.test/fire-2', ROUTINE_FIRE_TOKEN_2: 'two',
    } as typeof env;
    const made = await createRequest(ctxOf(on, OWNER), { ...FEATURE, title: 'Việc khi hết hạn mức' });
    await approveIfPending(ctxOf(on, OWNER), made.id);
    const urls: string[] = [];
    const fetcher = (async (url: string) => {
      urls.push(url);
      return new Response('limit', { status: url.endsWith('fire-1') ? 429 : 200 });
    }) as unknown as typeof fetch;
    const now = Date.now();
    expect(await fireStandby(on, now, fetcher)).toBe('fired');
    expect(urls[0]).toBe('https://api.test/fire-1');
    expect(urls.slice(1).every((u) => u.endsWith('fire-2'))).toBe(true);
    urls.length = 0;
    // Next round inside the cool-down: account 1 is not asked at all.
    await on.DB.prepare(`DELETE FROM settings WHERE key = 'standby_fired_at'`).run();
    const second = await createRequest(ctxOf(on, OWNER), { ...FEATURE, title: 'Việc vòng sau' });
    await approveIfPending(ctxOf(on, OWNER), second.id);
    await fireStandby(on, now + FIRE_GAP_MS + 1000, fetcher);
    expect(urls.length).toBeGreaterThan(0);
    expect(urls.every((u) => u.endsWith('fire-2'))).toBe(true);
    expect(ACCOUNT_COOLDOWN_MS).toBeGreaterThan(FIRE_GAP_MS);
  });

  it('keeps an idle session on its repo instead of waking a new one for the next request (2026-11-21)', async () => {
    const { env } = await setup();
    const on = { ...env, ROUTINE_FIRE_URL: 'https://api.test/fire-1', ROUTINE_FIRE_TOKEN: 'one' } as typeof env;
    await on.DB.prepare("UPDATE projects SET github = 'example-org/site-backup' WHERE id = 'site-backup'").run();
    const ask = async () => (await handleDispatch(on, new Request('https://rt.test/mcp/dispatch', {
      method: 'POST', headers: { Authorization: 'Bearer dispatch-secret' },
      body: JSON.stringify({ mode: 'batch', project_id: 'site-backup', wait: true }),
    }), none)).json() as Promise<{ state: string; wait_seconds?: number }>;
    expect(await ask()).toMatchObject({ state: 'idle', wait_seconds: WAIT_POLL_SECONDS });
    const made = await createRequest(ctxOf(on, OWNER), { ...FEATURE, project_id: 'site-backup', title: 'Việc mới khi có phiên chờ' });
    await approveIfPending(ctxOf(on, OWNER), made.id);
    // The pad-order work still wakes sessions; the SR request waits for the session already on SR.
    await on.DB.prepare("UPDATE requests SET status = 'done' WHERE project_id = 'pad-order'").run();
    const urls: string[] = [];
    const fetcher = (async (url: string) => { urls.push(url); return new Response('{}'); }) as unknown as typeof fetch;
    expect(await fireStandby(on, Date.now(), fetcher)).toBe('idle');
    expect(urls).toEqual([]);
    expect(await ask()).toMatchObject({ state: 'batch' });
  });

  it('lets a waiting session go after WAIT_IDLE_MS of idleness (2026-11-21)', async () => {
    const { env } = await setup();
    const start = Date.now();
    let t = start;
    while (t - start < WAIT_IDLE_MS) {
      expect(await keepWaiting(env, 'site-backup', 'account-2', t)).toBe(WAIT_POLL_SECONDS);
      t += WAIT_POLL_SECONDS * 1000;
    }
    expect(await keepWaiting(env, 'site-backup', 'account-2', t)).toBeNull();
    expect(await liveWaiters(env, t)).toEqual([]);
  });

  it('reports a failed wake instead of hiding it', async () => {
    const { env } = await setup();
    const on = { ...env, ROUTINE_FIRE_URL: 'https://api.test/fire', ROUTINE_FIRE_TOKEN: 'bad' } as typeof env;
    const fetcher = (async () => new Response('unauthorized', { status: 401 })) as unknown as typeof fetch;
    await expect(fireStandby(on, Date.now(), fetcher)).rejects.toThrow('HTTP 401');
  });
});

describe('toolchain routines (RT-0667)', () => {
  type Answer = { state: string; project_id?: string; code?: string; reason?: string; wait_seconds?: number; items?: Array<{ code: string }> };
  const code = (id: number) => `RT-${String(id).padStart(4, '0')}`;
  const ask = async (env: ReturnType<typeof testEnv>, body: Record<string, unknown>): Promise<Answer> =>
    (await handleDispatch(env, new Request('https://rt.test/mcp/dispatch', {
      method: 'POST', headers: { Authorization: 'Bearer dispatch-secret' }, body: JSON.stringify(body),
    }), none)).json() as Promise<Answer>;

  /** pad-order (dotnet) has the two requests of setup(); site-backup (go) one more. */
  async function mixed() {
    const { env, high, low } = await setup();
    await env.DB.prepare("UPDATE projects SET toolchain = 'dotnet' WHERE id = 'pad-order'").run();
    await env.DB.prepare("UPDATE projects SET github = 'example-org/site-backup', toolchain = 'go' WHERE id = 'site-backup'").run();
    const sr = await createRequest(ctxOf(env, OWNER), { ...FEATURE, project_id: 'site-backup', title: 'Việc Go của SR' });
    await approveIfPending(ctxOf(env, OWNER), sr.id);
    return { env, high, low, sr: sr.id };
  }

  it('hands a toolchain session only requests of projects with that toolchain, in single and batch mode', async () => {
    const { env, high, low, sr } = await mixed();
    expect(await ask(env, { toolchain: 'flutter' })).toMatchObject({ state: 'idle' });
    expect(await ask(env, { toolchain: 'go' })).toMatchObject({ state: 'work', project_id: 'site-backup', code: code(sr) });
    expect(await ask(env, { toolchain: 'go' })).toMatchObject({ state: 'idle' });
    const first = await ask(env, { mode: 'batch', toolchain: 'dotnet' });
    const second = await ask(env, { mode: 'batch', toolchain: 'dotnet' }); // one request per batch
    expect(first).toMatchObject({ state: 'batch', project_id: 'pad-order' });
    expect([...(first.items ?? []), ...(second.items ?? [])].map((i) => i.code).sort()).toEqual([code(high), code(low)].sort());
  });

  it('keeps today\'s behaviour without a toolchain, with an empty one and with one it does not know', async () => {
    const { env } = await mixed();
    expect(await ask(env, { toolchain: '' })).toMatchObject({ state: 'work' });
    expect(await ask(env, { toolchain: 'rust' })).toMatchObject({ state: 'work' });
    expect(await ask(env, {})).toMatchObject({ state: 'work' });
    expect(await ask(env, {})).toMatchObject({ state: 'idle' });
  });

  it('lets a waiting toolchain session take only its toolchain\'s project and end on another one', async () => {
    const { env, sr } = await mixed();
    // A session of the go routine asked to wait on a dotnet project: idle at once, no wait (it would hold the slot).
    const other = await ask(env, { mode: 'batch', project_id: 'pad-order', wait: true, toolchain: 'go' });
    expect(other).toMatchObject({ state: 'idle', reason: expect.stringContaining('dotnet') });
    expect(other.wait_seconds).toBeUndefined();
    expect(await liveWaiters(env, Date.now())).toEqual([]);
    const own = await ask(env, { mode: 'batch', project_id: 'site-backup', wait: true, toolchain: 'go' });
    expect(own).toMatchObject({ state: 'batch', project_id: 'site-backup', items: [{ code: code(sr) }] });
    expect(await ask(env, { mode: 'batch', project_id: 'site-backup', wait: true, toolchain: 'go' }))
      .toMatchObject({ state: 'idle', wait_seconds: WAIT_POLL_SECONDS });
  });

  it('logs an unknown toolchain on the first ask of a run, not on every poll of a waiting session', async () => {
    const { env } = await mixed();
    const warned: string[] = [];
    const original = console.warn;
    console.warn = (line: string) => { warned.push(line); };
    try {
      await ask(env, { mode: 'batch', toolchain: 'rust' });
      await ask(env, { mode: 'batch', project_id: 'pad-order', wait: true, toolchain: 'rust' });
    } finally {
      console.warn = original;
    }
    const unknown = warned.map((l) => JSON.parse(l) as Record<string, unknown>).filter((l) => l.event === 'dispatch_toolchain_unknown');
    expect(unknown).toEqual([expect.objectContaining({ account: 'account-1', toolchain: 'rust' })]);
  });

  it('wakes the toolchain routine of each waiting request and the general routine where the account has none', async () => {
    const { env } = await mixed();
    const on = {
      ...env, ROUTINE_FIRE_URL: 'https://api.test/fire-1', ROUTINE_FIRE_TOKEN: 'one',
      ROUTINE_FIRE_URL_DOTNET: 'https://api.test/dotnet-1', ROUTINE_FIRE_TOKEN_DOTNET: 'd1',
    } as typeof env;
    const urls: string[] = [];
    const tokens: string[] = [];
    const fetcher = (async (url: string, init?: RequestInit) => {
      urls.push(url);
      tokens.push((init?.headers as Record<string, string>).Authorization ?? '');
      return new Response('{}');
    }) as unknown as typeof fetch;
    const logged: string[] = [];
    const original = console.info;
    console.info = (line: string) => { logged.push(line); };
    try {
      expect(await fireStandby(on, Date.now(), fetcher)).toBe('fired');
    } finally {
      console.info = original;
    }
    // Two dotnet requests wake the dotnet routine twice; the go request has no go routine: the general one stands in.
    expect([...urls].sort()).toEqual(['https://api.test/dotnet-1', 'https://api.test/dotnet-1', 'https://api.test/fire-1']);
    expect(tokens.filter((t) => t === 'Bearer d1').length).toBe(2);
    const wakes = logged.map((l) => JSON.parse(l) as Record<string, unknown>).filter((l) => l.event === 'standby_wake');
    expect(wakes.map((w) => [w.account, w.toolchain, w.fallback]).sort()).toEqual([
      ['account-1', 'dotnet', false], ['account-1', 'dotnet', false], ['account-1', 'go', true],
    ]);
  });

  it('wakes for a request that has a free slot, not one a waiting session will take itself', async () => {
    const { env } = await mixed();
    const urgent = await createRequest(ctxOf(env, OWNER), { ...FEATURE, priority: 'urgent', title: 'Việc dotnet khẩn' });
    await approveIfPending(ctxOf(env, OWNER), urgent.id);
    const on = {
      ...env, ROUTINE_FIRE_URL: 'https://api.test/fire-1', ROUTINE_FIRE_TOKEN: 'one',
      ROUTINE_FIRE_URL_DOTNET: 'https://api.test/dotnet-1', ROUTINE_FIRE_TOKEN_DOTNET: 'd1',
      ROUTINE_FIRE_URL_GO: 'https://api.test/go-1', ROUTINE_FIRE_TOKEN_GO: 'g1',
    } as typeof env;
    // A session waits on pad-order and takes its three requests itself (WAITER_TAKES): only site-backup has a free slot,
    // so the one wake goes to the go routine although the most urgent request is dotnet.
    await keepWaiting(on, 'pad-order', 'account-1', Date.now());
    const urls: string[] = [];
    const fetcher = (async (url: string) => { urls.push(url); return new Response('{}'); }) as unknown as typeof fetch;
    expect(await fireStandby(on, Date.now(), fetcher)).toBe('fired');
    expect(urls).toEqual(['https://api.test/go-1']);
  });

  it('wakes only the general routine for projects without a toolchain, as before', async () => {
    const { env } = await setup();
    const on = {
      ...env, ROUTINE_FIRE_URL: 'https://api.test/fire-1', ROUTINE_FIRE_TOKEN: 'one',
      ROUTINE_FIRE_URL_WEB: 'https://api.test/web-1', ROUTINE_FIRE_TOKEN_WEB: 'w1',
    } as typeof env;
    const urls: string[] = [];
    const fetcher = (async (url: string) => { urls.push(url); return new Response('{}'); }) as unknown as typeof fetch;
    expect(await fireStandby(on, Date.now(), fetcher)).toBe('fired');
    expect(urls).toEqual(['https://api.test/fire-1', 'https://api.test/fire-1']);
  });
});

describe('cloud holds and incidents (RT-0735)', () => {
  const code = (id: number) => `RT-${String(id).padStart(4, '0')}`;
  const call = (env: ReturnType<typeof testEnv>, token: string, name: string, args: Record<string, unknown>) =>
    handleCloudMcp(env, new Request('https://rt.test/mcp/cloud', {
      method: 'POST', headers: { Authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    }), none);
  const holdOf = (env: ReturnType<typeof testEnv>, id: number) =>
    env.DB.prepare('SELECT claimed_by, claim_until, claim_renewed_at FROM requests WHERE id = ?').bind(id)
      .first<{ claimed_by: string; claim_until: string; claim_renewed_at: string }>();
  /** An approved alert incident (bug, high), filed last, so neither its id nor its priority puts it first. */
  async function incident(env: ReturnType<typeof testEnv>, title = 'Cảnh báo: endpoint kiểm tra schema bị timeout lặp lại') {
    const made = await createRequest(ctxOf(env, PARTNER), { ...FEATURE, title });
    await approveIfPending(ctxOf(env, OWNER), made.id);
    await env.DB.prepare("UPDATE requests SET type = 'bug', priority = 'high' WHERE id = ?").bind(made.id).run();
    return made.id;
  }

  it('a request its cloud session parks on a schedule no longer carries the cloud mark; the dispatch park keeps it', async () => {
    const { env, high } = await setup();
    const first = await dispatchNext(env, none);
    if (first.state !== 'work') throw new Error('expected work');
    expect((await holdOf(env, high))?.claimed_by).toBe('cloud'); // grant() parks it as "working" and keeps its claim
    const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
    const resume = Date.now() + 2 * 60_000;
    const parked = await call(env, first.pass.token, 'set_waiting', { id: first.code, waiting_on: 'scheduled', note: 'Chờ CI chạy xong rồi làm tiếp', resume_at: new Date(resume).toISOString() });
    expect(((await parked.json()) as { result: { isError?: boolean } }).result.isError).toBeUndefined();
    expect(await holdOf(env, high)).toMatchObject({ claimed_by: '', claim_until: '' });
    expect(info.mock.calls.map((c) => JSON.parse(String(c[0])) as Record<string, unknown>))
      .toContainEqual(expect.objectContaining({ event: 'cloud_hold_released', request: first.code, reason: 'parked_scheduled' }));
    // The session's closing call (save_handoff) before the schedule is due does not take the mark back.
    await call(env, first.pass.token, 'save_handoff', { id: first.code, done: 'Đã sửa', remaining: 'Chờ CI rồi deploy theo runbook' });
    expect((await holdOf(env, high))?.claimed_by).toBe('');
    // Due: a new session takes it at once, though the old pass was used minutes ago (it left before the schedule fell due).
    expect(await dispatchNext(env, none, resume + 60_000, 'pad-order')).toMatchObject({ state: 'work', code: first.code });
    info.mockRestore();
  });

  it('a session that calls on its request once its schedule fell due holds it again, and the call renews the hold', async () => {
    const { env, high } = await setup();
    const t0 = Date.now();
    const first = await dispatchNext(env, none, t0);
    if (first.state !== 'work') throw new Error('expected work');
    await env.DB.prepare("UPDATE requests SET claimed_by = '', claim_until = '', waiting_note = 'Chờ CI xong', waiting_until = ? WHERE id = ?")
      .bind(new Date(t0 + 60_000).toISOString(), high).run();
    await keepCloudClaim(env, high, t0 + 30_000); // not due yet: still parked, no mark
    expect((await holdOf(env, high))?.claimed_by).toBe('');
    const back = t0 + 2 * 60_000;
    await keepCloudClaim(env, high, back);
    await env.DB.prepare('UPDATE cloud_passes SET last_seen_at = ? WHERE request_id = ?').bind(new Date(back).toISOString(), high).run();
    expect(await holdOf(env, high)).toMatchObject({ claimed_by: 'cloud', claim_renewed_at: new Date(back).toISOString() });
    const next = await dispatchNext(env, none, back + 60_000);
    expect(next.state === 'work' && next.code).not.toBe(first.code); // the session that came back keeps it
    await keepCloudClaim(env, high, back + 5 * 60_000);
    expect((await holdOf(env, high))?.claim_renewed_at).toBe(new Date(back + 5 * 60_000).toISOString());
  });

  it('re-takes a due unheld request although its pass was last seen right after the schedule fell due (RT-0886)', async () => {
    const { env, high } = await setup();
    const t0 = Date.now();
    const first = await dispatchNext(env, none, t0);
    if (first.state !== 'work') throw new Error('expected work');
    // The session parked the request with a schedule that was due at once and made its last call a second later; nobody holds it.
    const due = t0 + 60_000;
    await env.DB.prepare("UPDATE requests SET claimed_by = '', claim_until = '', waiting_note = 'Làm tiếp ngay', waiting_until = ? WHERE id = ?")
      .bind(new Date(due).toISOString(), high).run();
    await env.DB.prepare('UPDATE cloud_passes SET last_seen_at = ? WHERE request_id = ?').bind(new Date(due + 1000).toISOString(), high).run();
    const next = await dispatchNext(env, none, due + 5 * 60_000, 'pad-order');
    expect(next).toMatchObject({ state: 'work', code: first.code });
  });

  it('hands an approved incident out before ordinary work, even urgent work; only unblockers go before it', async () => {
    const { env, high } = await setup();
    await env.DB.prepare("UPDATE requests SET priority = 'urgent' WHERE id = ?").bind(high).run();
    const alert = await incident(env);
    expect(await dispatchNext(env, none)).toMatchObject({ state: 'work', code: code(alert) });
    expect(await dispatchNext(env, none)).toMatchObject({ state: 'work', code: code(high) });
    const fresh = await setup();
    const second = await incident(fresh.env);
    await fresh.env.DB.prepare('UPDATE requests SET unblocker = 1 WHERE id = ?').bind(fresh.low).run();
    expect(await dispatchNext(fresh.env, none)).toMatchObject({ state: 'work', code: code(fresh.low) });
    expect(await dispatchNext(fresh.env, none)).toMatchObject({ state: 'work', code: code(second) });
  });

  it('wakes the first session of a round for the approved incident', async () => {
    const { env } = await setup();
    const alert = await incident(env);
    const on = { ...env, ROUTINE_FIRE_URL: 'https://api.test/fire-1', ROUTINE_FIRE_TOKEN: 'one' } as typeof env;
    const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
    expect(await fireStandby(on, Date.now(), (async () => new Response('{}')) as unknown as typeof fetch)).toBe('fired');
    const wakes = info.mock.calls.map((c) => JSON.parse(String(c[0])) as Record<string, unknown>).filter((l) => l.event === 'standby_wake');
    expect(wakes[0]).toMatchObject({ for_request: code(alert) });
    info.mockRestore();
  });

  it('logs why an approved incident was not handed out', async () => {
    const { env } = await setup();
    const alert = await incident(env);
    const stuck = await incident(env, 'Cảnh báo: lỗi build Xcode chỉ máy iMac xử lý được');
    await env.DB.prepare('UPDATE requests SET requires_imac = 1 WHERE id = ?').bind(stuck).run();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    expect(await fireStandby(env, Date.now())).toBe('off'); // no routine to wake
    const lines = warn.mock.calls.map((c) => JSON.parse(String(c[0])) as Record<string, unknown>).filter((l) => l.event === 'incident_not_dispatched');
    expect(lines).toContainEqual(expect.objectContaining({ request: code(alert), project: 'pad-order', reason: 'off' }));
    expect(lines).toContainEqual(expect.objectContaining({ request: code(stuck), reason: 'not_dispatchable', requires_imac: 1 }));
    // Handed out: no line any more. The one the cloud can never take is not repeated every round, only hourly.
    const linesOf = () => warn.mock.calls.map((c) => JSON.parse(String(c[0])) as Record<string, unknown>).filter((l) => l.event === 'incident_not_dispatched');
    warn.mockClear();
    await dispatchNext(env, none);
    const now = Date.now();
    await fireStandby(env, now);
    expect(linesOf()).toEqual([]);
    await fireStandby(env, now + NOT_DISPATCHABLE_LOG_MS + 60_000);
    expect(linesOf().map((l) => l.request)).toEqual([code(stuck)]);
    warn.mockRestore();
  });

  it('never takes the cloud mark back on a request that waits for the iMac', async () => {
    const { env, high } = await setup();
    const t0 = Date.now();
    const first = await dispatchNext(env, none, t0);
    if (first.state !== 'work') throw new Error('expected work');
    const due = new Date(t0 + 60_000).toISOString();
    const back = t0 + 2 * 60_000;
    await env.DB.prepare("UPDATE requests SET claimed_by = '', claim_until = '', waiting_note = '[cần iMac] cần khóa ký', waiting_until = ? WHERE id = ?")
      .bind(due, high).run();
    await keepCloudClaim(env, high, back);
    expect((await holdOf(env, high))?.claimed_by).toBe('');
    await env.DB.prepare("UPDATE requests SET waiting_note = 'Chờ build xong', requires_imac = 1 WHERE id = ?").bind(high).run();
    await keepCloudClaim(env, high, back);
    expect((await holdOf(env, high))?.claimed_by).toBe('');
    await env.DB.prepare('UPDATE requests SET requires_imac = 0 WHERE id = ?').bind(high).run();
    await keepCloudClaim(env, high, back); // the same call on an ordinary due park does take it back
    expect((await holdOf(env, high))?.claimed_by).toBe('cloud');
  });
});
