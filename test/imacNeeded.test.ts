import { describe, expect, it } from 'vitest';
import { candidates, DISPATCH_NOTE } from '../src/services/cloudDispatch';
import { watcherCheckin } from '../src/services/fleet';
import { namesImacAsActor } from '../src/services/imacNeeded';
import { syncImacPreference } from '../src/services/imacPreference';
import { createRequest } from '../src/services/requests';
import { AGENT, FEATURE, ctxOf, testEnv } from './d1';

type Env = ReturnType<typeof testEnv>;

const row = (env: Env, id: number) => env.DB.prepare('SELECT requires_imac, imac_pref FROM requests WHERE id = ?').bind(id)
  .first<{ requires_imac: number; imac_pref: number }>();
const approved = async (env: Env) => (await createRequest(ctxOf(env, AGENT), FEATURE, { ownerDirect: true })).id;
const iso = (offsetMs: number) => new Date(Date.now() + offsetMs).toISOString();
const event = (env: Env, id: number, kind: string, detail: string, at: string, actor = 'AI') => env.DB.prepare(
  "INSERT INTO events (request_id, actor, actor_kind, kind, detail, created_at) VALUES (?, ?, 'agent', ?, ?, ?)",
).bind(id, actor, kind, detail, at).run();
const waiting = async (env: Env, id: number, note: string, at: string, extra = '') => {
  await env.DB.prepare(`UPDATE requests SET status = 'in_progress', waiting_note = ?2 ${extra} WHERE id = ?1`).bind(id, note).run();
  await event(env, id, 'waiting', note, at);
};
const handoff = (env: Env, id: number, note: string, at: string) => env.DB.prepare(
  "UPDATE requests SET status = 'in_progress', handoff_note = ?2, handoff_at = ?3 WHERE id = ?1",
).bind(id, note, at).run();
const releases = async (env: Env, id: number, n: number, from = -60_000) => {
  for (let i = 0; i < n; i++) await event(env, id, 'claim_released', 'nhả claim', iso(from + i * 1000), 'AI (điều phối dự phòng)');
};

describe('reading who must act', () => {
  it('names the iMac as actor in Vietnamese and English, not when it says the opposite', () => {
    for (const yes of ['Còn lại: iMac thực hiện build Xcode', 'Chờ phiên iMac chạy simulator iOS', 'iMac: kiểm thiết bị tại khách sạn', 'Needs the iMac to run macOS keychain', 'bắt buộc iMac: mạng LAN tại khách sạn'])
      expect(namesImacAsActor(yes), yes).toBe(true);
    // RT-1072: naming the iMac without physical work is not enough.
    for (const no of ['Không cần iMac, cloud làm được', 'no iMac needed', 'đã deploy xong', 'iMac đã ký bản 1.3.40 hôm qua',
      'Còn lại: iMac thực hiện mint khoá', 'Chờ phiên iMac cấp quyền', 'iMac: chạy ct-build', 'bắt buộc iMac'])
      expect(namesImacAsActor(no), no).toBe(false);
  });
});

describe('content says the iMac must act (RT-1062)', () => {
  it('marks a handoff or decision naming the iMac; the cloud no longer picks it; kept when the iMac goes quiet', async () => {
    const env = testEnv();
    const byHandoff = await approved(env);
    const byDecision = await approved(env);
    const plain = await approved(env);
    await handoff(env, byHandoff, 'Đã xong: viết code.\nCòn lại: iMac thực hiện build Xcode và chạy simulator iOS.', iso(-1000));
    await event(env, byDecision, 'decision', 'AI hub tự chọn: iMac thực hiện kiểm thiết bị tại khách sạn', iso(-1000));
    const sync = await syncImacPreference(env);
    expect(sync.needed.sort()).toEqual([byHandoff, byDecision].sort());
    for (const id of [byHandoff, byDecision]) expect(await row(env, id)).toMatchObject({ requires_imac: 1, imac_pref: 3 });
    expect(await row(env, plain)).toMatchObject({ requires_imac: 0 });
    const picked = (await candidates(env, Date.now())).map((c) => c.id);
    expect(picked).not.toContain(byHandoff);
    expect(picked).not.toContain(byDecision);
    // iMac online then signs off: RT-1056 releases only its own preference marks, never these.
    await watcherCheckin(env, { machine: 'imac', free_units: 4 });
    await syncImacPreference(env);
    await watcherCheckin(env, { machine: 'imac', offline: true });
    expect((await syncImacPreference(env)).released).toEqual([]);
    expect(await row(env, byHandoff)).toMatchObject({ requires_imac: 1, imac_pref: 3 });
    const logged = await env.DB.prepare("SELECT COUNT(*) AS n FROM events WHERE kind = 'imac_needed'").first<{ n: number }>();
    expect(logged?.n).toBe(2);
  });

  it('the cloud dispatcher itself marks before choosing', async () => {
    const env = testEnv();
    const id = await approved(env);
    await handoff(env, id, 'Còn lại: iMac thực hiện build Xcode', iso(-1000));
    expect((await candidates(env, Date.now())).map((c) => c.id)).not.toContain(id);
    expect(await row(env, id)).toMatchObject({ requires_imac: 1, imac_pref: 3 });
  });

  it('only the newest word counts; the done part, the dispatcher note and blocked work are ignored', async () => {
    const env = testEnv();
    const stale = await approved(env);
    const donePart = await approved(env);
    const dispatcherNote = await approved(env);
    const blocked = await approved(env);
    const blocker = await approved(env);
    await handoff(env, stale, 'Còn lại: build Xcode từ iMac', iso(-60_000));
    await waiting(env, stale, 'Chờ owner chọn phương án giao diện', iso(-1000));
    await handoff(env, donePart, 'Đã xong: iMac thực hiện build Xcode.\nCòn lại: cloud viết test.', iso(-1000));
    await event(env, dispatcherNote, 'decision', 'AI hub tự chọn: chờ iMac chạy simulator iOS', iso(-60_000));
    await waiting(env, dispatcherNote, `${DISPATCH_NOTE}.`, iso(-1000));
    await waiting(env, blocked, 'Chờ iMac chạy simulator iOS', iso(-1000), `, waiting_blocked_by = ${blocker}`);
    const sync = await syncImacPreference(env);
    expect(sync.needed).toEqual([dispatcherNote]);
    for (const id of [stale, donePart, blocked]) expect(await row(env, id)).toMatchObject({ requires_imac: 0, imac_pref: 0 });
  });
});

describe('cloud keeps putting work down (RT-1062, RT-1072)', () => {
  it('no longer moves work released twice to the online iMac: the cloud upgrades itself', async () => {
    const env = testEnv();
    const looped = await approved(env);
    await releases(env, looped, 3);
    await watcherCheckin(env, { machine: 'imac', free_units: 4 });
    const sync = await syncImacPreference(env);
    expect(sync).not.toHaveProperty('looped');
    expect(await row(env, looped)).toMatchObject({ requires_imac: 0, imac_pref: 0 });
  });
});
