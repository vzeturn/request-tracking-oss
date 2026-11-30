import { afterEach, describe, expect, it, vi } from 'vitest';
import { createRequest } from '../src/services/requests';
import { act } from '../src/services/workflow';
import { DISPATCH_NOTE, dispatchNext, fireStandby, keepCloudClaim, reportOverdue } from '../src/services/cloudDispatch';
import { claimWork } from '../src/services/fleet';
import { DUE_IDLE_MS, ORPHAN_GRACE_MS, orphanGraceMs, reclaimDueLeases, releaseOrphanCloudHolds } from '../src/services/dueLeases';
import { FEATURE, OWNER, PARTNER, ctxOf, testEnv } from './d1';

const none = () => undefined;
const iso = (ms: number) => new Date(ms).toISOString();
const min = (n: number) => n * 60_000;

/** RT-0392: the RT-0310 state, a machine lease on a due scheduled request nobody works. */
async function stuck(opts: { dueAgo?: number; touchedAgo?: number; claimedAgo?: number; note?: string } = {}) {
  const env = testEnv({ FILE_LINK_SECRET: 'test-secret', CLOUD_DISPATCH_TOKEN: 'dispatch-secret' } as never);
  await env.DB.prepare("UPDATE projects SET github = 'example-org/acme-pad-order' WHERE id = 'pad-order'").run();
  const created = await createRequest(ctxOf(env, PARTNER), FEATURE);
  await act(ctxOf(env, OWNER), created.id, 'approve');
  const now = Date.now();
  await env.DB.prepare(
    `UPDATE requests SET status = 'in_progress', waiting_on = 'scheduled', waiting_until = ?, waiting_note = ?, updated_at = ?,
       claimed_by = 'imac', claim_until = ?, claimed_at = ? WHERE id = ?`,
  ).bind(iso(now - min(opts.dueAgo ?? 361)), opts.note ?? 'Chờ build', iso(now - min(opts.touchedAgo ?? 400)),
    iso(now + min(72)), iso(now - min(opts.claimedAgo ?? 500)), created.id).run();
  const row = () => env.DB.prepare('SELECT claimed_by, claim_until, claimed_at FROM requests WHERE id = ?').bind(created.id).first<{ claimed_by: string; claim_until: string; claimed_at: string }>();
  return { env, id: created.id, code: `RT-${String(created.id).padStart(4, '0')}`, now, row };
}

const logs = () => {
  const spy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  return { lines: () => spy.mock.calls.map((c) => JSON.parse(String(c[0])) as Record<string, unknown>) };
};

afterEach(() => vi.restoreAllMocks());

describe('due scheduled leases (RT-0392)', () => {
  it('takes back the RT-0310 lease in one cron round and lets the cloud take it', async () => {
    const { env, code, now, row } = await stuck();
    const log = logs();
    expect(DUE_IDLE_MS).toBe(20 * 60_000);
    expect(await dispatchNext(env, none, now)).toMatchObject({ state: 'idle' });
    expect(await fireStandby(env, now)).toBe('off');
    expect((await row())?.claimed_by).toBe('');
    expect(log.lines()).toContainEqual(expect.objectContaining({ event: 'due_lease_revoked', request: code, holder: 'imac', reason: 'holder_idle' }));
    expect(await dispatchNext(env, none, now)).toMatchObject({ state: 'work', code });
  });

  it('records why an idle hold was released, without counting the event as activity', async () => {
    const { env, id, now, row } = await stuck();
    await env.DB.prepare("UPDATE requests SET claim_renewed_at = ? WHERE id = ?").bind(iso(now - min(450)), id).run();
    await env.DB.prepare("INSERT INTO machines (id, name, note, free_units, weekly_pct, projects, alerted, seen_at, created_at) VALUES ('imac', 'imac', '', 1, NULL, '[]', 0, ?, ?)")
      .bind(iso(now - min(2)), iso(now - min(900))).run();
    const before = await env.DB.prepare('SELECT updated_at FROM requests WHERE id = ?').bind(id).first<{ updated_at: string }>();
    logs();
    const [decision] = await reclaimDueLeases(env, now);
    expect(decision).toMatchObject({ action: 'revoked', claimed_at: iso(now - min(500)), renewed_at: iso(now - min(450)), holder_seen_at: iso(now - min(2)), last_write: before?.updated_at });
    const event = await env.DB.prepare("SELECT detail, actor_kind FROM events WHERE request_id = ? AND kind = 'due_lease_revoked'").bind(id).first<{ detail: string; actor_kind: string }>();
    expect(event?.actor_kind).toBe('agent');
    for (const part of ['imac', iso(now - min(500)), iso(now - min(450)), iso(now - min(2)), before?.updated_at ?? '']) expect(event?.detail).toContain(part);
    const after = await env.DB.prepare('SELECT updated_at FROM requests WHERE id = ?').bind(id).first<{ updated_at: string }>();
    expect(after?.updated_at).toBe(before?.updated_at);
    expect((await row())?.claimed_by).toBe('');
  });

  it('writes no event for an active holder and names the facts in the log', async () => {
    const { env, id, now } = await stuck({ dueAgo: 30, claimedAgo: 5 });
    const log = logs();
    const [decision] = await reclaimDueLeases(env, now);
    expect(decision).toMatchObject({ action: 'kept', reason: 'holder_active', holder_seen_at: '' });
    const events = await env.DB.prepare("SELECT COUNT(*) AS n FROM events WHERE request_id = ? AND kind = 'due_lease_revoked'").bind(id).first<{ n: number }>();
    expect(events?.n).toBe(0);
    expect(log.lines()).toContainEqual(expect.objectContaining({ event: 'due_lease_kept', claimed_at: expect.any(String), last_write: expect.any(String) }));
  });

  it('refuses to renew a lease nobody worked, and renews one with recent activity', async () => {
    const { env, id, now, row } = await stuck();
    const log = logs();
    expect(await claimWork(env, { machine: 'imac', id }, now)).toMatchObject({ claimed: false, holder: '', claim_until: '', reason: expect.stringContaining('361') });
    expect((await row())?.claimed_by).toBe('');
    expect(log.lines()).toContainEqual(expect.objectContaining({ event: 'due_lease_revoked', reason: 'renewal_refused_idle', holder: 'imac', claimed_at: expect.any(String), last_write: expect.any(String) }));
    const event = await env.DB.prepare("SELECT detail FROM events WHERE request_id = ? AND kind = 'due_lease_revoked'").bind(id).first<{ detail: string }>();
    expect(event?.detail).toContain('Gỡ quyền giữ của máy imac');
    const busy = await stuck({ touchedAgo: 5 });
    expect(await claimWork(busy.env, { machine: 'imac', id: busy.id }, busy.now)).toMatchObject({ claimed: true });
  });

  it('keeps [cần iMac] and active holders, and ignores a request not yet due', async () => {
    const imac = await stuck({ note: '[cần iMac] cần thiết bị' });
    const log = logs();
    expect(await reclaimDueLeases(imac.env, imac.now)).toEqual([expect.objectContaining({ action: 'kept', reason: 'needs_imac' })]);
    expect((await imac.row())?.claimed_by).toBe('imac');
    const active = await stuck({ dueAgo: 30, claimedAgo: 5 });
    expect(await reclaimDueLeases(active.env, active.now)).toEqual([expect.objectContaining({ action: 'kept', reason: 'holder_active' })]);
    expect((await active.row())?.claimed_by).toBe('imac');
    const future = await stuck({ dueAgo: -60 });
    expect(await reclaimDueLeases(future.env, future.now)).toEqual([]);
    expect((await future.row())?.claimed_by).toBe('imac');
    expect(log.lines().map((l) => l.event)).toEqual(['due_lease_kept', 'due_lease_kept']);
    expect(log.lines().map((l) => l.reason)).toEqual(['needs_imac', 'holder_active']);
  });

  it('lists a machine-held due request as held_by_machine', async () => {
    const { env, code, now } = await stuck({ dueAgo: 30, claimedAgo: 5 });
    logs();
    expect(await reportOverdue(env, now)).toEqual([expect.objectContaining({ request: code, reason: 'held_by_machine', holder: 'imac' })]);
  });

  it('gives a lease back on release, only for its own holder', async () => {
    const { env, id, now, row } = await stuck({ dueAgo: 30, claimedAgo: 5 });
    vi.spyOn(console, 'info').mockImplementation(() => undefined);
    expect(await claimWork(env, { machine: 'other', id, release: true }, now)).toMatchObject({ claimed: false, reason: 'released' });
    expect((await row())?.claimed_by).toBe('imac');
    expect(await claimWork(env, { machine: 'imac', id, release: true }, now)).toMatchObject({ claimed: false, reason: 'released' });
    expect((await row())?.claimed_by).toBe('');
    const event = await env.DB.prepare("SELECT actor FROM events WHERE request_id = ? AND kind = 'claim_released'").bind(id).first<{ actor: string }>();
    expect(event?.actor).toBe('imac');
  });

  it('sets claimed_at on a fresh claim only', async () => {
    const { env, id, now, row } = await stuck();
    await env.DB.prepare("UPDATE requests SET status = 'approved', waiting_on = '', waiting_until = '', claimed_by = '', claim_until = '', claimed_at = '' WHERE id = ?").bind(id).run();
    await env.DB.prepare("UPDATE projects SET github = '' WHERE id = 'pad-order'").run();
    expect(await claimWork(env, { machine: 'imac', id }, now)).toMatchObject({ claimed: true });
    expect((await row())?.claimed_at).toBe(iso(now));
    const renewed = () => env.DB.prepare('SELECT claim_renewed_at FROM requests WHERE id = ?').bind(id).first<{ claim_renewed_at: string }>();
    expect((await renewed())?.claim_renewed_at).toBe(iso(now));
    expect(await claimWork(env, { machine: 'imac', id }, now + min(30))).toMatchObject({ claimed: true });
    expect((await row())?.claimed_at).toBe(iso(now));
    expect((await renewed())?.claim_renewed_at).toBe(iso(now + min(30)));
  });

  it('counts a renewal of a due, still-active lease as a hand-off, so the session gets DUE_IDLE_MS to show work', async () => {
    const { env, id, now, row } = await stuck({ dueAgo: 10, touchedAgo: 60, claimedAgo: 60 });
    expect(await claimWork(env, { machine: 'imac', id }, now)).toMatchObject({ claimed: true });
    expect((await row())?.claimed_at).toBe(iso(now));
    expect((await reclaimDueLeases(env, now + min(15)))[0]).toMatchObject({ reason: 'holder_active' });
    expect((await reclaimDueLeases(env, now + DUE_IDLE_MS + min(1)))[0]).toMatchObject({ reason: 'holder_idle' });
  });

  it('leaves cloud holds to the cloud step, never to the machine one', async () => {
    const { env, id, now } = await stuck();
    await env.DB.prepare("UPDATE requests SET claimed_by = 'cloud' WHERE id = ?").bind(id).run();
    logs();
    expect(await reclaimDueLeases(env, now)).toEqual([]);
  });

  it('treats retaking its own lapsed lease as a fresh claim', async () => {
    const { env, id, now, row } = await stuck();
    await env.DB.prepare("UPDATE requests SET status = 'in_progress', waiting_on = '', waiting_until = '', claim_until = ? WHERE id = ?").bind(iso(now - min(1)), id).run();
    await env.DB.prepare("UPDATE projects SET github = '' WHERE id = 'pad-order'").run();
    expect(await claimWork(env, { machine: 'imac', id }, now)).toMatchObject({ claimed: true });
    expect((await row())?.claimed_at).toBe(iso(now));
  });
});

/**
 * RT-0735: the RT-0412 state. A lead batch went silent, the self-check handed its requests back (due now, claim run out,
 * pass revoked) but the request still names "cloud" as its holder; `opts` shape the other cloud holds.
 */
async function cloudHeld(opts: { dueAgo?: number; claimLeft?: number; seenAgo?: number; revoked?: number; note?: string } = {}) {
  const env = testEnv({ FILE_LINK_SECRET: 'test-secret', CLOUD_DISPATCH_TOKEN: 'dispatch-secret' } as never);
  await env.DB.prepare("UPDATE projects SET github = 'example-org/acme-pad-order' WHERE id = 'pad-order'").run();
  const created = await createRequest(ctxOf(env, PARTNER), FEATURE);
  await act(ctxOf(env, OWNER), created.id, 'approve');
  const now = Date.now();
  const code = `RT-${String(created.id).padStart(4, '0')}`;
  expect(await dispatchNext(env, none, now)).toMatchObject({ state: 'work', code }); // a real cloud grant, then aged below
  const dueAgo = opts.dueAgo ?? 30;
  await env.DB.prepare('UPDATE requests SET waiting_note = ?, waiting_until = ?, claim_until = ? WHERE id = ?')
    .bind(opts.note ?? 'Tự kiểm tra sức khoẻ: phiên trưởng nhóm đã im, trả cả lô về hàng chờ.', iso(now - min(dueAgo)),
      iso(now + min(opts.claimLeft ?? -dueAgo)), created.id).run();
  await env.DB.prepare('UPDATE cloud_passes SET revoked = ?, last_seen_at = ? WHERE request_id = ?')
    .bind(opts.revoked ?? 1, iso(now - min(opts.seenAgo ?? 115)), created.id).run();
  const row = () => env.DB.prepare('SELECT claimed_by, claim_until FROM requests WHERE id = ?').bind(created.id).first<{ claimed_by: string; claim_until: string }>();
  const released = () => env.DB.prepare("SELECT detail FROM events WHERE request_id = ? AND kind = 'claim_released'").bind(created.id).all<{ detail: string }>();
  return { env, id: created.id, code, now, row, released };
}

describe('orphan cloud holds (RT-0735)', () => {
  it('releases the RT-0412 hold in the 5-minute round, on record, and a session takes the request', async () => {
    const { env, code, now, row, released } = await cloudHeld();
    const log = logs();
    expect(await fireStandby(env, now)).toBe('off'); // the release runs every round, even with the fire switched off
    expect(await row()).toEqual({ claimed_by: '', claim_until: '' });
    expect(log.lines()).toContainEqual(expect.objectContaining({ event: 'cloud_hold_released', request: code, reason: 'claim_expired', pass_revoked: 1 }));
    const [event] = (await released()).results;
    expect(event?.detail).toContain('hạn giữ đã hết');
    expect(event?.detail).toContain(iso(now - min(30)));
    expect(await dispatchNext(env, none, now)).toMatchObject({ state: 'work', code });
    // Idempotent: the next round finds nothing left to release.
    expect(await releaseOrphanCloudHolds(env, now + min(5))).toEqual([]);
  });

  it('keeps the hold of a cloud session that still calls, and logs the kept due one', async () => {
    // The dispatch's working schedule, renewed by the session's calls: never due, never touched.
    const working = await cloudHeld({ dueAgo: -20, claimLeft: 20, seenAgo: 2, revoked: 0, note: `${DISPATCH_NOTE}.` });
    logs();
    expect(await releaseOrphanCloudHolds(working.env, working.now)).toEqual([]);
    expect((await working.row())?.claimed_by).toBe('cloud');
    // A session that resumed its own due schedule (called after it fell due) keeps it, and so does the dispatcher.
    const resumed = await cloudHeld({ dueAgo: 15, claimLeft: 29, seenAgo: 1, revoked: 0, note: 'Chờ build xong' });
    const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
    expect(await releaseOrphanCloudHolds(resumed.env, resumed.now)).toEqual([expect.objectContaining({ action: 'kept', reason: 'session_active' })]);
    expect((await resumed.row())?.claimed_by).toBe('cloud');
    expect(info.mock.calls.map((c) => JSON.parse(String(c[0])) as Record<string, unknown>))
      .toContainEqual(expect.objectContaining({ event: 'cloud_hold_kept', request: resumed.code, reason: 'session_active' }));
    expect((await resumed.released()).results).toHaveLength(0);
    expect(await dispatchNext(resumed.env, none, resumed.now)).toMatchObject({ state: 'idle' });
  });

  it('releases a live hold nobody called on since it fell due, after the grace, and the answer is taken at once', async () => {
    // The owner answered 3 minutes ago; the session's last call was 7 minutes before that and its claim still runs.
    const { env, code, now, row } = await cloudHeld({ dueAgo: 3, claimLeft: 20, seenAgo: 10, revoked: 0, note: 'Chủ dự án đã trả lời: duyệt. AI làm tiếp.' });
    const log = logs();
    expect(ORPHAN_GRACE_MS).toBe(5 * 60_000);
    expect(await releaseOrphanCloudHolds(env, now)).toEqual([expect.objectContaining({ action: 'kept', reason: 'in_grace' })]);
    expect((await row())?.claimed_by).toBe('cloud');
    const later = now + min(3);
    expect(await releaseOrphanCloudHolds(env, later)).toEqual([expect.objectContaining({ action: 'released', reason: 'no_call_since_due' })]);
    expect(log.lines()).toContainEqual(expect.objectContaining({ event: 'cloud_hold_released', request: code, reason: 'no_call_since_due' }));
    // Released, its pass used 16 minutes ago before the answer: still taken at once (the session left before it fell due).
    expect(await dispatchNext(env, none, later)).toMatchObject({ state: 'work', code });
  });

  it('RT-1151 data: a live hold silent 12 minutes after it fell due is released and re-taken, within one 5-minute round of the threshold (RT-1154)', async () => {
    // Due 12 minutes ago, claim runs 5 more minutes, the session's last call was before it fell due.
    const { env, code, now, row } = await cloudHeld({ dueAgo: 12, claimLeft: 5, seenAgo: 20, revoked: 0, note: 'Chờ build xong' });
    const log = logs();
    expect(await releaseOrphanCloudHolds(env, now)).toEqual([expect.objectContaining({ action: 'released', reason: 'no_call_since_due' })]);
    expect((await row())?.claimed_by).toBe('');
    expect(log.lines()).toContainEqual(expect.objectContaining({ event: 'cloud_hold_released', request: code, reason: 'no_call_since_due' }));
    expect(await dispatchNext(env, none, now)).toMatchObject({ state: 'work', code });
  });

  it('the grace is a setting (orphan_grace_minutes) and an out-of-range value falls back to the default (RT-1154)', async () => {
    const { env, now, row } = await cloudHeld({ dueAgo: 8, claimLeft: 20, seenAgo: 20, revoked: 0, note: 'Chờ build xong' });
    logs();
    await env.DB.prepare("INSERT INTO settings (key, value, updated_at) VALUES ('orphan_grace_minutes', '10', ?)").bind(iso(now)).run();
    expect(await releaseOrphanCloudHolds(env, now)).toEqual([expect.objectContaining({ action: 'kept', reason: 'in_grace' })]);
    await env.DB.prepare("UPDATE settings SET value = '1' WHERE key = 'orphan_grace_minutes'").run();
    expect(await orphanGraceMs(env)).toBe(ORPHAN_GRACE_MS);
    expect(await releaseOrphanCloudHolds(env, now)).toEqual([expect.objectContaining({ action: 'released' })]);
    expect((await row())?.claimed_by).toBe('');
  });

  it('logs one dispatch_skip line per overdue request with the reason (RT-1154)', async () => {
    const { env, code, now } = await cloudHeld({ dueAgo: 12, claimLeft: 5, seenAgo: 20, revoked: 0, note: 'Chờ build xong' });
    const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
    logs();
    await reportOverdue(env, now);
    expect(info.mock.calls.map((c) => JSON.parse(String(c[0])) as Record<string, unknown>)).toContainEqual(expect.objectContaining({ event: 'dispatch_skip', request: code, reason: 'held_by_cloud', label: expect.stringContaining('phiên cloud') }));
  });

  it('catch-up: releases the mark a session left on its own schedule, not yet due', async () => {
    const { env, code, now, row, released } = await cloudHeld({ dueAgo: -60, claimLeft: 25, seenAgo: 5, revoked: 0, note: 'Chờ CI xong rồi làm tiếp' });
    const log = logs();
    expect(await releaseOrphanCloudHolds(env, now)).toEqual([expect.objectContaining({ action: 'released', reason: 'parked_by_session', request: code })]);
    expect((await row())?.claimed_by).toBe('');
    expect(log.lines()).toContainEqual(expect.objectContaining({ event: 'cloud_hold_released', request: code, reason: 'parked_by_session' }));
    expect((await released()).results[0]?.detail).toContain('tự đặt lịch');
    // Not due yet: nobody takes it before its time.
    expect(await dispatchNext(env, none, now)).toMatchObject({ state: 'idle' });
  });

  it('keeps a hold its session renewed just before the round', async () => {
    const { env, id, now, row } = await cloudHeld({ dueAgo: 30, claimLeft: -1, seenAgo: 40, revoked: 0, note: 'Chờ build xong' });
    // The session calls just before the round: its renewed claim and fresh call are a live session.
    await keepCloudClaim(env, id, now);
    await env.DB.prepare('UPDATE cloud_passes SET last_seen_at = ? WHERE request_id = ?').bind(iso(now), id).run();
    logs();
    expect(await releaseOrphanCloudHolds(env, now)).toEqual([expect.objectContaining({ action: 'kept', reason: 'session_active' })]);
    expect((await row())?.claimed_by).toBe('cloud');
  });

  it('leaves the hold to a session that renews it between the read and the release (compare-and-swap)', async () => {
    const RELEASE = "UPDATE requests SET claimed_by = '', claim_until = '', claim_account = '' WHERE id = ? AND claimed_by = ? AND claim_until = ?";
    const renewals: Array<[string, (id: number, now: number) => [string, unknown[]]]> = [
      // The session's call extends the claim.
      ['claim renewed', (id, now) => ['UPDATE requests SET claim_until = ? WHERE id = ?', [iso(now + min(30)), id]]],
      // The schedule moves (the owner answers again, or the dispatch's working schedule moves with a call).
      ['schedule moved', (id, now) => ['UPDATE requests SET waiting_until = ? WHERE id = ?', [iso(now - min(1)), id]]],
    ];
    for (const [, renew] of renewals) {
      const { env, id, code, now, row, released } = await cloudHeld();
      const prepare = env.DB.prepare.bind(env.DB);
      // Lands the renewal right after releaseOrphanCloudHolds read the row and right before its guarded UPDATE runs.
      env.DB.prepare = ((sql: string) => {
        const stmt = prepare(sql);
        if (!sql.startsWith(RELEASE)) return stmt;
        return {
          bind: (...params: unknown[]) => ({
            run: async () => {
              const [text, args] = renew(id, now);
              await prepare(text).bind(...args).run();
              return stmt.bind(...params).run();
            },
          }),
        };
      }) as never;
      const log = logs();
      expect(await releaseOrphanCloudHolds(env, now)).toEqual([]);
      expect((await row())?.claimed_by).toBe('cloud');
      expect((await released()).results).toHaveLength(0);
      expect(log.lines().filter((l) => l.event === 'cloud_hold_released' && l.request === code)).toEqual([]);
      vi.restoreAllMocks();
    }
  });
});
