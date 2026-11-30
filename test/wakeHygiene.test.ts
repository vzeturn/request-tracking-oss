import { describe, expect, it } from 'vitest';
import { withAccountConfig } from '../src/services/accountConfig';
import { fireTargets } from '../src/services/accountLanes';
import { firesFor, noteWake } from '../src/services/accountSilence';
import { DISPATCH_NOTE, reportOverdue } from '../src/services/cloudDispatch';
import { setDispatchTuning } from '../src/services/dispatchTuning';
import { createRequest } from '../src/services/requests';
import { noProgressHolds, releaseHandedOff, RELEASERS } from '../src/services/wakeHygiene';
import { FEATURE, OWNER, ctxOf, testEnv } from './d1';

const iso = (ms: number): string => new Date(ms).toISOString();
const MIN = 60_000;

/** RT-0904: wakes are paced per hour, handed-off work is freed at once, and work that never moves rests. */
describe('wake hygiene (RT-0904)', () => {
  it('keeps each account under fires_per_hour in any 60 minutes', async () => {
    const env = await withAccountConfig(testEnv({ ROUTINE_FIRE_URL: 'https://api.test/f1', ROUTINE_FIRE_TOKEN: 't1' } as never));
    await setDispatchTuning(ctxOf(env, OWNER), { fires_per_hour: 2 });
    const target = fireTargets(env).find((t) => t.name === 'account-1')!;
    const t0 = Date.parse('2026-11-24T01:00:00.000Z');
    expect(await firesFor(env, target, t0)).toBe(Math.min(target.fires, 2));
    await noteWake(env, target.name, t0);
    expect(await firesFor(env, target, t0 + MIN)).toBe(Math.min(target.fires, 1));
    await noteWake(env, target.name, t0 + MIN);
    expect(await firesFor(env, target, t0 + 2 * MIN)).toBe(0);
    // The first wake leaves the window an hour later: one wake is free again.
    expect(await firesFor(env, target, t0 + 60 * MIN + 30_000)).toBe(Math.min(target.fires, 1));
  });

  async function heldByCloud(env: ReturnType<typeof testEnv>, now: number, handoffAgo: number, seenAgo: number): Promise<number> {
    const made = await createRequest(ctxOf(env, OWNER), FEATURE);
    await env.DB.prepare(
      `UPDATE requests SET status = 'in_progress', claimed_by = 'cloud', claimed_at = ?1, claim_until = ?2, claim_account = 'account-4',
         waiting_on = 'scheduled', waiting_note = ?3, waiting_until = ?2, handoff_at = ?4 WHERE id = ?5`,
    ).bind(iso(now - 20 * MIN), iso(now + 10 * MIN), `${DISPATCH_NOTE}.`, iso(now - handoffAgo), made.id).run();
    await env.DB.prepare("INSERT INTO cloud_passes (request_id, session, expires_at, revoked, last_seen_at, created_at) VALUES (?, 's1', ?, 0, ?, ?)")
      .bind(made.id, now + 3600_000, iso(now - seenAgo), iso(now - 20 * MIN)).run();
    return made.id;
  }

  it('frees the claim of a session whose last call was save_handoff, and only then', async () => {
    const env = testEnv();
    const now = Date.parse('2026-11-24T02:00:00.000Z');
    const ended = await heldByCloud(env, now, 10 * MIN, 10 * MIN - 20_000); // handed off, then a closing call 20 s later
    const working = await heldByCloud(env, now, 10 * MIN, 2 * MIN); // went on working after the handoff
    const fresh = await heldByCloud(env, now, 1 * MIN, 1 * MIN); // handed off a minute ago: still inside the quiet window
    expect(await releaseHandedOff(env, now)).toEqual([ended]);
    const row = await env.DB.prepare('SELECT claimed_by, waiting_until FROM requests WHERE id = ?').bind(ended).first<{ claimed_by: string; waiting_until: string }>();
    expect(row).toEqual({ claimed_by: '', waiting_until: iso(now) });
    const event = await env.DB.prepare("SELECT actor FROM events WHERE request_id = ? AND kind = 'claim_released'").bind(ended).first<{ actor: string }>();
    expect(event?.actor).toBe(RELEASERS[0]);
    for (const id of [working, fresh]) {
      expect(await env.DB.prepare('SELECT claimed_by FROM requests WHERE id = ?').bind(id).first<string>('claimed_by')).toBe('cloud');
    }
    await setDispatchTuning(ctxOf(env, OWNER), { release_on_handoff: false });
    expect(await releaseHandedOff(env, now + 60 * MIN)).toEqual([]);
  });

  it('rests a request after no_progress_wakes releases in a row with no progress, for no_progress_backoff_minutes', async () => {
    const env = testEnv();
    const now = Date.parse('2026-11-24T03:00:00.000Z');
    const stuck = (await createRequest(ctxOf(env, OWNER), FEATURE)).id;
    const moving = (await createRequest(ctxOf(env, OWNER), FEATURE)).id;
    const event = (id: number, kind: string, ago: number, actor = RELEASERS[0]) => env.DB.prepare(
      "INSERT INTO events (request_id, actor, actor_kind, kind, detail, created_at) VALUES (?, ?, 'agent', ?, '', ?)",
    ).bind(id, actor, kind, iso(now - ago)).run();
    for (const id of [stuck, moving]) for (const ago of [50, 40, 30]) await event(id, 'claim_released', ago * MIN, RELEASERS[ago === 40 ? 1 : 0]);
    await event(moving, 'work_logged', 35 * MIN, 'AI (cloud)');
    expect([...await noProgressHolds(env, [stuck, moving], now)]).toEqual([stuck]);
    expect((await noProgressHolds(env, [stuck], now + 31 * MIN)).size).toBe(0); // the last release is 61 minutes old
    // RT-0886: the overdue report names the rest as the reason instead of an unexplained 'queue'.
    await env.DB.prepare("UPDATE requests SET status = 'in_progress', waiting_on = 'scheduled', waiting_until = ?, waiting_note = 'Chờ' WHERE id = ?")
      .bind(iso(now - 20 * MIN), stuck).run();
    await env.DB.prepare("UPDATE projects SET active = 1, github = 'o/r' WHERE id = (SELECT project_id FROM requests WHERE id = ?)").bind(stuck).run();
    const warned = console.warn;
    console.warn = () => undefined;
    try { expect((await reportOverdue(env, now)).find((o) => o.request.endsWith(String(stuck).padStart(4, '0')))?.blocked_by).toBe('wake_backoff'); }
    finally { console.warn = warned; }
    // A machine giving back work it had no room for (RT-0890) is not a session that failed.
    const machine = (await createRequest(ctxOf(env, OWNER), FEATURE)).id;
    for (const ago of [50, 40, 30]) await event(machine, 'claim_released', ago * MIN, 'AI (iMac)');
    expect((await noProgressHolds(env, [machine], now)).size).toBe(0);
    await setDispatchTuning(ctxOf(env, OWNER), { no_progress_wakes: 0 });
    expect((await noProgressHolds(env, [stuck], now)).size).toBe(0);
  });
});
