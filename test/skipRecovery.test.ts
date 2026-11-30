import { describe, expect, it } from 'vitest';
import { fireStandby } from '../src/services/cloudDispatch';
import { setCloudDispatch } from '../src/services/cloudOff';
import { watcherCheckin } from '../src/services/fleet';
import { loadSkips, skipDetail } from '../src/services/dispatchSkips';
import { createRequest } from '../src/services/requests';
import { checkSkipStreaks } from '../src/services/skipEscalation';
import { setSetting } from '../src/services/settings';
import { act } from '../src/services/workflow';
import { FEATURE, OWNER, PARTNER, ctxOf, testEnv } from './d1';

/** RT-1329: cloud_off skip reasons name their source, incidents are not stuck behind it, long skip streaks escalate. */
const MIN = 60_000;
const FIRE = { ROUTINE_FIRE_URL: 'https://api.test/fire-1', ROUTINE_FIRE_TOKEN: 'one', CLOUD_DISPATCH_TOKEN: 'dispatch-secret' };

async function setup() {
  const env = testEnv({ FILE_LINK_SECRET: 'test-secret', ...FIRE } as never);
  await env.DB.prepare("INSERT INTO settings (key, value, updated_at) VALUES ('dispatch_tuning', '{\"min_queue_to_wake\":5}', '2026-01-01T00:00:00Z')").run();
  await env.DB.prepare("UPDATE projects SET github = 'example-org/acme-pad-order' WHERE id = 'pad-order'").run();
  return env;
}
async function approved(env: ReturnType<typeof testEnv>, extra: Record<string, unknown> = {}) {
  const made = await createRequest(ctxOf(env, PARTNER), { ...FEATURE, priority: 'normal' });
  await act(ctxOf(env, OWNER), made.id, 'approve');
  if (extra.type) await env.DB.prepare('UPDATE requests SET type = ?, priority = ? WHERE id = ?').bind(extra.type, extra.priority, made.id).run();
  return made.id;
}
const recorder = () => {
  const urls: string[] = [];
  return { urls, fetcher: (async (url: string) => { urls.push(url); return new Response('{"type":"routine_fire"}'); }) as unknown as typeof fetch };
};
const off = (env: ReturnType<typeof testEnv>, now: number) => setCloudDispatch(ctxOf(env, OWNER), { off: true, reason: 'chủ dự án tắt' }, now);

describe('cloud_off skip reason source (RT-1329)', () => {
  it('names the setting and that a watcher is alive', async () => {
    const env = await setup();
    const id = await approved(env);
    await env.DB.prepare("UPDATE requests SET status='in_progress', waiting_on='scheduled', waiting_until=?, waiting_note='x', claimed_by='' WHERE id=?")
      .bind(new Date(Date.now() - 30 * MIN).toISOString(), id).run();
    await watcherCheckin(env, { machine: 'imac', free_units: 4 });
    const now = Date.now();
    await off(env, now);
    await fireStandby(env, now, recorder().fetcher);
    let { lastRound, skips } = await loadSkips(env, now);
    expect(skips.get(id)?.reason).toBe('cloud_off');
    expect(skipDetail(skips.get(id), lastRound)).toContain('cloud_dispatch_off');
    expect(skipDetail(skips.get(id), lastRound)).toContain('watcher iMac còn điểm danh');
    // lost watcher heartbeat: the reason says so instead of promising an iMac takes it
    ({ lastRound, skips } = await loadSkips(env, now + 30 * MIN));
    expect(skipDetail(skips.get(id), lastRound)).toContain('KHÔNG có watcher iMac nào điểm danh');
  });
});

describe('incidents and cloud_off (RT-1329)', () => {
  it('cloud off, no watcher: a high incident wakes the cloud at once, a normal request does not', async () => {
    const env = await setup();
    await approved(env);
    const now = Date.now();
    await off(env, now);
    const normal = recorder();
    expect(await fireStandby(env, now, normal.fetcher)).toBe('off');
    expect(normal.urls).toEqual([]);
    await approved(env, { type: 'bug', priority: 'high', title: 'Sự cố cron đọc thiếu dữ liệu' });
    const inc = recorder();
    expect(await fireStandby(env, now + 10 * MIN, inc.fetcher)).toBe('fired');
    expect(inc.urls).toEqual(['https://api.test/fire-1']);
  });

  it('cloud off, watcher alive: the incident is left to the watcher', async () => {
    const env = await setup();
    await approved(env, { type: 'bug', priority: 'high', title: 'Sự cố khác' });
    await watcherCheckin(env, { machine: 'imac', free_units: 4 });
    const now = Date.now();
    await off(env, now);
    const r = recorder();
    expect(await fireStandby(env, now, r.fetcher)).toBe('off');
    expect(r.urls).toEqual([]);
  });
});

describe('skip streak escalation (RT-1329)', () => {
  it('alerts once when a request passes the rounds threshold, which is a setting, and forgets it when gone', async () => {
    const env = await setup();
    const id = await approved(env);
    const now = Date.now();
    const at = new Date(now).toISOString();
    await env.DB.prepare("INSERT INTO dispatch_skips (request_id, reason, streak, first_at, last_at) VALUES (?, 'cloud_off', 29, ?, ?)").bind(id, at, at).run();
    const sent: Array<[string, boolean]> = [];
    const send = async (m: string, c: boolean) => { sent.push([m, c]); };
    expect(await checkSkipStreaks(env, now, send)).toEqual([]);
    await env.DB.prepare('UPDATE dispatch_skips SET streak = 30 WHERE request_id = ?').bind(id).run();
    expect(await checkSkipStreaks(env, now, send)).toEqual([id]);
    expect(await checkSkipStreaks(env, now, send)).toEqual([]);
    expect(sent).toHaveLength(1);
    expect(sent[0][1]).toBe(true);
    await env.DB.prepare('DELETE FROM dispatch_skips').run();
    await checkSkipStreaks(env, now, send);
    await setSetting(env, 'dispatch_skip_alert_rounds', '5', at);
    await env.DB.prepare("INSERT INTO dispatch_skips (request_id, reason, streak, first_at, last_at) VALUES (?, 'cloud_off', 6, ?, ?)").bind(id, at, at).run();
    expect(await checkSkipStreaks(env, now, send)).toEqual([id]);
  });
});
