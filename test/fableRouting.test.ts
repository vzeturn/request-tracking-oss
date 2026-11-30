import { describe, expect, it } from 'vitest';
import { parseFableTiers, promoteToFable, setFableRouting } from '../src/services/fableRouting';
import { watcherCheckin } from '../src/services/fleet';
import { syncImacPreference } from '../src/services/imacPreference';
import { createRequest, getRequest, setRequiresImac } from '../src/services/requests';
import { accountTakes, fableRouteIds, routeWork, routesOf } from '../src/services/workRouting';
import { AGENT, FEATURE, OWNER, ctxOf, testEnv } from './d1';

const NOW = Date.parse('2026-11-26T04:00:00Z');
const hard = routeWork({ title: 'Đổi kiến trúc đồng bộ', type: 'change', triage_tier: 'hard' });
const critical = routeWork({ title: 'Hoàn tiền khi khách huỷ lịch', type: 'feature', triage_tier: 'hard' });

/** RT-1301: only critical work must use Fable (replaces the RT-1300 list of tiers). */
describe('fable tiers', () => {
  it('is critical by default: empty, expired or unreadable', () => {
    expect(parseFableTiers('', NOW).tiers).toEqual(['critical']);
    expect(parseFableTiers(JSON.stringify({ tiers: [], until: '2026-11-25T00:00:00Z' }), NOW).tiers).toEqual(['critical']);
    expect(parseFableTiers(JSON.stringify({ tiers: [] }), NOW).tiers).toEqual(['critical']);
    expect(parseFableTiers('{bad', NOW).tiers).toEqual(['critical']);
  });

  it('drops every tier but critical from a live setting, and a live empty list is off', () => {
    expect(parseFableTiers(JSON.stringify({ tiers: ['standard', 'hard', 'critical', 'frontier', 'x'], until: '2026-11-29T16:59:59Z' }), NOW).tiers).toEqual(['critical']);
    expect(parseFableTiers(JSON.stringify({ tiers: ['hard'], until: '2026-11-29T16:59:59Z' }), NOW).tiers).toEqual([]);
    expect(parseFableTiers(JSON.stringify({ tiers: [], until: '2026-11-29T16:59:59Z' }), NOW).tiers).toEqual([]);
  });

  it('promotes critical work to Fable build + review and leaves hard and standard work alone', () => {
    expect(critical.tier).toBe('critical');
    const r = promoteToFable(critical, ['critical'], true);
    expect(r).toMatchObject({ tier: 'frontier', model: 'fable', reviewer: 'fable', lead_may_do: false });
    expect(r.reason).toContain('RT-1301');
    expect(accountTakes(['sonnet', 'opus'], r)).toBe(false);
    expect(promoteToFable(critical, ['critical'], false)).toBe(critical);
    expect(promoteToFable(hard, ['critical'], true)).toBe(hard);
    const plain = routeWork({ title: 'Thêm cột', type: 'feature', triage_tier: 'standard' });
    expect(promoteToFable(plain, ['critical'], true)).toBe(plain);
  });

  it('accepts only critical, and off holds for its hours then the default is back', async () => {
    const env = testEnv();
    const owner = ctxOf(env, OWNER);
    await expect(setFableRouting(owner, { tiers: ['hard', 'critical'] }, NOW)).rejects.toThrow(/critical/);
    expect((await setFableRouting(owner, { off: true, hours: 2 }, NOW)).tiers).toEqual([]);
    expect((await setFableRouting(owner, {}, NOW + 3 * 3_600_000)).tiers).toEqual(['critical']);
    expect((await setFableRouting(owner, { tiers: ['critical'] }, NOW)).tiers).toEqual(['critical']);
  });
});

type Env = ReturnType<typeof testEnv>;
const mark = (env: Env, id: number) => env.DB.prepare('SELECT requires_imac, imac_pref FROM requests WHERE id = ?').bind(id)
  .first<{ requires_imac: number; imac_pref: number }>();
async function open(env: Env, title: string, tier = 'hard'): Promise<number> {
  const made = await createRequest(ctxOf(env, AGENT), { ...FEATURE, title }, { ownerDirect: true });
  await env.DB.prepare("INSERT INTO triage (request_id, request_updated_at, state, tier, created_at) VALUES (?, 'x', 'ok', ?, '2026-11-26T00:00:00Z')").bind(made.id, tier).run();
  return made.id;
}
const online = (env: Env, projects: string[] = [FEATURE.project_id]) => watcherCheckin(env, { machine: 'imac', free_units: 4, projects });

/** RT-1301: Fable runs on the iMac only; the cloud never gets a Fable route. */
describe('fable work goes to the iMac', () => {
  it('marks critical work for the online iMac and nothing else; the cloud route stops at Opus', async () => {
    const env = testEnv();
    const money = await open(env, 'Hoàn tiền khi khách huỷ lịch');
    const wide = await open(env, 'Đổi kiến trúc đồng bộ');
    const plain = await open(env, 'Thêm bộ lọc theo ngày', 'standard');
    await online(env);
    const sync = await syncImacPreference(env);
    expect(sync.fable).toEqual({ marked: [money], released: [] });
    expect(await mark(env, money)).toEqual({ requires_imac: 1, imac_pref: 5 });
    expect(await mark(env, wide)).toEqual({ requires_imac: 0, imac_pref: 0 });
    expect(await mark(env, plain)).toEqual({ requires_imac: 0, imac_pref: 0 });
    expect((await getRequest(ctxOf(env, AGENT), money)).fable_route).toBe(true);
    expect((await getRequest(ctxOf(env, AGENT), wide)).fable_route).toBe(false);
    const cloud = await routesOf(env, [money, wide]);
    expect(cloud.get(money)).toMatchObject({ tier: 'critical', model: 'opus', reviewer: 'opus' });
    expect([...cloud.values()].some((r) => r.model === 'fable' || r.reviewer === 'fable')).toBe(false);
    expect(await fableRouteIds(env, [money, wide, plain])).toEqual([money]);
    // A second pass changes nothing: the mark is physical-free but not taken off (imac_pref 5).
    expect((await syncImacPreference(env)).fable).toEqual({ marked: [], released: [] });
    expect(await mark(env, money)).toEqual({ requires_imac: 1, imac_pref: 5 });
  });

  it('gives the work back to the cloud when the iMac signs off', async () => {
    const env = testEnv();
    const money = await open(env, 'Hoàn tiền khi khách huỷ lịch');
    await online(env);
    await syncImacPreference(env);
    await watcherCheckin(env, { machine: 'imac', offline: true });
    expect((await syncImacPreference(env)).fable).toEqual({ marked: [], released: [money] });
    expect(await mark(env, money)).toEqual({ requires_imac: 0, imac_pref: 0 });
    const event = await env.DB.prepare("SELECT detail FROM events WHERE request_id = ? AND kind = 'imac_mark_removed'").bind(money).first<{ detail: string }>();
    expect(event?.detail).toContain('RT-1301');
  });

  it('leaves it with the cloud when no iMac is online or the iMac lacks the project', async () => {
    const env = testEnv();
    const money = await open(env, 'Hoàn tiền khi khách huỷ lịch');
    expect((await syncImacPreference(env)).fable.marked).toEqual([]);
    await online(env, ['some-other-project']);
    expect((await syncImacPreference(env)).fable.marked).toEqual([]);
    expect(await mark(env, money)).toEqual({ requires_imac: 0, imac_pref: 0 });
  });

  it('takes the mark off when Fable routing is turned off, and never re-marks what the owner took off by hand', async () => {
    const env = testEnv();
    const money = await open(env, 'Hoàn tiền khi khách huỷ lịch');
    const other = await open(env, 'Thanh toán thẻ bị trừ hai lần');
    await online(env);
    expect((await syncImacPreference(env)).fable.marked.sort()).toEqual([money, other].sort());
    await setRequiresImac(ctxOf(env, OWNER), other, { requires_imac: false });
    await online(env);
    expect((await syncImacPreference(env)).fable).toEqual({ marked: [], released: [] });
    expect(await mark(env, other)).toEqual({ requires_imac: 0, imac_pref: 2 });
    await setFableRouting(ctxOf(env, OWNER), { off: true });
    await online(env);
    expect((await syncImacPreference(env)).fable).toEqual({ marked: [], released: [money] });
    expect(await mark(env, money)).toEqual({ requires_imac: 0, imac_pref: 0 });
  });
});
