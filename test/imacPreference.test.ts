import { describe, expect, it } from 'vitest';
import { watcherCheckin } from '../src/services/fleet';
import { syncImacPreference } from '../src/services/imacPreference';
import { assertPhysicalImac, createRequest, setRequiresImac } from '../src/services/requests';
import { needsPhysicalMachine, releaseNonPhysicalMarks } from '../src/services/cloudPrep';
import { parseTuning, TUNING_KEY } from '../src/services/dispatchTuning';
import { setSetting } from '../src/services/settings';
import { AGENT, FEATURE, OWNER, ctxOf, testEnv } from './d1';

type Env = ReturnType<typeof testEnv>;

const row = (env: Env, id: number) => env.DB.prepare('SELECT requires_imac, imac_pref FROM requests WHERE id = ?').bind(id)
  .first<{ requires_imac: number; imac_pref: number }>();
const approved = async (env: Env, extra: Record<string, unknown> = {}, requiresImac = false) =>
  createRequest(ctxOf(env, AGENT), { ...FEATURE, ...extra }, { ownerDirect: true, requiresImac });
const removed = (env: Env, id: number) => env.DB.prepare("SELECT detail FROM events WHERE request_id = ? AND kind = 'imac_mark_removed'").bind(id).first<{ detail: string }>();

describe('only physical work needs the iMac (RT-1072)', () => {
  it('tells a real machine from a missing key, role or tool', () => {
    for (const yes of ['Build bản iOS trên Xcode và simulator', 'Kiểm thử thiết bị tại khách sạn qua mạng LAN', 'Đăng nhập bằng thiết bị của owner (passkey)', 'Build bản iOS bằng Flutter rồi ký'])
      expect(needsPhysicalMachine(yes), yes).toBe(true);
    for (const no of ['Đăng nhập vào máy chủ production', 'Lỗi in hoá đơn tại khách sạn X', 'Chị Lan tại quầy', 'payment simulator', 'Ưu tiên iMac cho dự án request-tracking', 'Thiếu khoá FLY_API_TOKEN_CHECKIN', 'Ghi chú có chữ iMac', 'Cloud nhả việc 2 lần', 'Chờ owner cấp quyền truy cập'])
      expect(needsPhysicalMachine(no), no).toBe(false);
  });

  it('no longer marks upgrade work of a preferred project when the iMac is online (RT-1056 source removed)', async () => {
    const env = testEnv();
    await setSetting(env, TUNING_KEY, JSON.stringify({ imac_prefer_projects: [FEATURE.project_id] }), new Date().toISOString());
    const upgrade = await approved(env);
    await watcherCheckin(env, { machine: 'imac', free_units: 4 });
    const sync = await syncImacPreference(env);
    expect(sync.state).toBe('online');
    expect(sync).not.toHaveProperty('marked');
    expect(await row(env, upgrade.id)).toMatchObject({ requires_imac: 0, imac_pref: 0 });
    expect(parseTuning(undefined).imac_offline_release_minutes).toBeGreaterThan(0);
  });

  it('takes a non-physical mark off an open request with an event saying why', async () => {
    const env = testEnv();
    const upgrade = await approved(env, {}, true);
    const sync = await syncImacPreference(env);
    expect(sync.released).toEqual([upgrade.id]);
    expect(await row(env, upgrade.id)).toMatchObject({ requires_imac: 0, imac_pref: 0 });
    expect((await removed(env, upgrade.id))?.detail).toContain('RT-1072');
  });

  it('keeps physical work, a mark set by the owner, and a closed request', async () => {
    const env = testEnv();
    const physical = await approved(env, { description: 'Build iOS trên Xcode, chạy simulator' }, true);
    const byOwner = await approved(env, {}, false);
    await setRequiresImac(ctxOf(env, OWNER), byOwner.id, { requires_imac: true });
    expect(await releaseNonPhysicalMarks(env, new Date().toISOString())).toEqual([]);
    expect(await row(env, physical.id)).toMatchObject({ requires_imac: 1 });
    expect(await row(env, byOwner.id)).toMatchObject({ requires_imac: 1 });
  });

  it('refuses an AI session marking non-physical work, allows it for physical work and the owner', async () => {
    const env = testEnv();
    const plain = await approved(env);
    await expect(setRequiresImac(ctxOf(env, AGENT), plain.id, { requires_imac: true })).rejects.toThrow(/máy thật/);
    expect(() => assertPhysicalImac({ title: 'x', description: 'Xcode build' })).not.toThrow();
    const physical = await approved(env, { description: 'Chạy thử giao diện trên simulator iOS của Xcode' });
    expect((await setRequiresImac(ctxOf(env, AGENT), physical.id, { requires_imac: true })).requires_imac).toBe(true);
    expect((await setRequiresImac(ctxOf(env, OWNER), plain.id, { requires_imac: true })).requires_imac).toBe(true);
  });
});

describe('iMac-only projects (owner 2026-11-29, ADR 0169)', () => {
  it('marks open work of an iMac-only project with imac_pref 6 and the release pass keeps it', async () => {
    const env = testEnv();
    await setSetting(env, TUNING_KEY, JSON.stringify({ imac_only_projects: [FEATURE.project_id] }), new Date().toISOString());
    const work = await approved(env);
    const sync = await syncImacPreference(env);
    expect(sync.imacOnly).toEqual([work.id]);
    expect(await row(env, work.id)).toMatchObject({ requires_imac: 1, imac_pref: 6 });
    expect(await releaseNonPhysicalMarks(env, new Date().toISOString())).toEqual([]);
    expect((await syncImacPreference(env)).imacOnly).toEqual([]); // marked once
  });

  it('leaves other projects, an owner-removed mark and a request held by a session', async () => {
    const env = testEnv();
    await setSetting(env, TUNING_KEY, JSON.stringify({ imac_only_projects: ['some-other-project'] }), new Date().toISOString());
    const other = await approved(env);
    expect((await syncImacPreference(env)).imacOnly).toEqual([]);
    await setSetting(env, TUNING_KEY, JSON.stringify({ imac_only_projects: [FEATURE.project_id] }), new Date().toISOString());
    await env.DB.prepare("UPDATE requests SET imac_pref = 2 WHERE id = ?").bind(other.id).run();
    const held = await approved(env);
    await env.DB.prepare("UPDATE requests SET claimed_by = 'cloud', claim_until = ? WHERE id = ?").bind(new Date(Date.now() + 600_000).toISOString(), held.id).run();
    expect((await syncImacPreference(env)).imacOnly).toEqual([]);
    expect(parseTuning(undefined).imac_only_projects).toEqual(['request-tracking']);
  });
});
