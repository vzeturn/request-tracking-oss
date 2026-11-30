import { describe, expect, it } from 'vitest';
import { ctxOf, testEnv, FEATURE, OWNER, PARTNER, approveIfPending } from './d1';
import type { OpsClient, OpsResponse } from '../src/ai/opsAgent';
import { routerPrompt, SuggestionSchema } from '../src/ai/modelRouter';
import { JOB_TIERS, modelFor } from '../src/ai/models';
import { createRequest } from '../src/services/requests';
import { guardSuggestion, riskOf, suggestionOf, withGuardHits, type Suggestion } from '../src/services/modelRouter';
import { runModelRouter } from '../src/services/modelRouterRun';
import { LANE_CAPABILITY, LANE_CONTRACT, LANES, laneOf, recordRoutingMiss, routeMisses, signInWordOnly } from '../src/services/laneFit';
import { LANE_FIT_KEY, parseLaneTuning } from '../src/services/laneTuning';
import { setSetting } from '../src/services/settings';

const NOW = Date.parse('2026-11-29T10:00:00.000Z');
const HOUR = 3600_000;

/** Records every prompt it is sent; answers in order. */
function fakeClient(answers: unknown[]): OpsClient & { prompts: string[] } {
  const client = {
    prompts: [] as string[],
    beta: { messages: { create: async (req: { messages: Array<{ content: string }> }) => {
      client.prompts.push(req.messages[0]!.content);
      return { stop_reason: 'end_turn', usage: { input_tokens: 900, output_tokens: 80 },
        content: [{ type: 'text', text: JSON.stringify(answers.shift()) }] } as unknown as OpsResponse;
    } } },
  };
  return client as unknown as OpsClient & { prompts: string[] };
}
const sug = (s: Partial<Suggestion>): Suggestion => ({ task_class: 'feature', model: 'sonnet', effort: 'medium', confidence: 0.9, reason: 'r', ...s });

describe('risk terms: POS, hotel and spa money and schema work (RT-1624)', () => {
  it('RT-1600/1608-like texts are money and risky, from the description whatever the pre-review tier', () => {
    const cases = [
      { title: 'Sổ thu chi tiền mặt', description: 'Ghi nhận tiền nộp vào và rút ra theo từng ca, in phiếu khi đóng ca.' },
      { title: 'Chuyển tiền giữa các két', description: 'Quỹ đầu ca, tiền đầu ca và báo cáo Z cuối ngày.' },
      { title: 'Màn hình cuối ngày', description: 'Thêm Z report và cash drawer count khi shift close.' },
      { title: 'Phụ thu cuối tuần', description: 'Thêm phụ thu vào hoá đơn phòng.' },
      { title: 'Tip cho nhân viên spa', description: 'Chia tip theo ca làm.' },
      { title: 'Giữ thẻ khi nhận phòng', description: 'Pre-auth thẻ tín dụng khi check-in.' },
    ];
    for (const c of cases) {
      const risk = riskOf({ ...c, triage_tier: 'standard', rule_tier: 'standard' });
      expect(risk.risky, c.title).toBe(true);
      expect(risk.hits.some((h) => h.startsWith('money:')), c.title).toBe(true);
    }
  });
  it('schema terms are migration', () => {
    for (const description of ['Cần bảng mới cho sổ quỹ.', 'Thêm cột mới vào phòng.', 'Add column note to orders', 'ALTER the bookings table']) {
      expect(riskOf({ title: 'Sổ', description, triage_tier: 'simple', rule_tier: 'standard' }).hits.some((h) => h.startsWith('migration:')), description).toBe(true);
    }
  });
  it('generic words never hit: ca alone, tip inside a word, tất cả làm, có thể tiến, chậm tiến độ, a UI drawer, CSS float', () => {
    for (const description of [
      'Sửa nút ca sĩ trên trang chủ', 'Hiện tooltip khi rê chuột', 'Tất cả làm lại màu nút', 'Có thể tiến hành sau', 'Chậm tiến độ vì thiếu ảnh',
      'Mở navigation drawer bên trái', 'CSS float: left cho ảnh', 'Liên quan tiến độ dự án', 'Hiện kết quả tìm kiếm',
    ]) {
      expect(riskOf({ title: 'Đổi giao diện', description, rule_tier: 'standard' }), description).toEqual({ risky: false, hits: [] });
    }
  });
});

describe('consistency guard: the router\'s own reason', () => {
  it('a money word in the reason makes a plain class money and risky', () => {
    const g = guardSuggestion(sug({ reason: 'Feature chạm tiền mặt theo ca' }));
    expect(g.suggestion?.task_class).toBe('money');
    expect(g.hits).toEqual(['reason:money']);
    expect(withGuardHits({ risky: false, hits: [] }, g.hits)).toEqual({ risky: true, hits: ['reason:money'] });
  });
  it('a migration word makes data_migration; a stronger class stays; a clean reason changes nothing', () => {
    expect(guardSuggestion(sug({ reason: 'Needs a new table and backfill' }))).toMatchObject({ suggestion: { task_class: 'data_migration' }, hits: ['reason:migration'] });
    expect(guardSuggestion(sug({ task_class: 'security_auth', reason: 'touches payment login' }))).toMatchObject({ suggestion: { task_class: 'security_auth' }, hits: ['reason:money'] });
    expect(guardSuggestion(sug({ reason: 'Small label change' }))).toEqual({ suggestion: sug({ reason: 'Small label change' }), hits: [] });
    expect(guardSuggestion(null)).toEqual({ suggestion: null, hits: [] });
  });
});

describe('router answer: est_hours and slices', () => {
  it('the schema asks for them and suggestionOf clamps them', () => {
    expect(Object.keys(SuggestionSchema.shape)).toEqual(expect.arrayContaining(['est_hours', 'slices']));
    expect(suggestionOf({ task_class: 'ui', model: 'sonnet', effort: 'low', confidence: 0.9, reason: 'r', est_hours: 1.26, slices: 2.7 })).toMatchObject({ est_hours: 1.3, slices: 2 });
    expect(suggestionOf({ task_class: 'ui', model: 'sonnet', effort: 'low', confidence: 0.9, reason: 'r', est_hours: -1, slices: 0 })).toMatchObject({ est_hours: null, slices: null });
    expect(suggestionOf({ task_class: 'ui', model: 'sonnet', effort: 'low', confidence: 0.9, reason: 'r' })).toMatchObject({ est_hours: null, slices: null });
  });
  it('the router runs on the strong tier', () => {
    expect(JOB_TIERS['modelRouter.triage']).toBe('strong');
    expect(modelFor({} as never, 'modelRouter.triage')).toBe('claude-sonnet-5-5');
  });
});

describe('lane fit contract', () => {
  const base = { task_class: 'feature', risky: false, confidence: 0.9, est_hours: 1.5 };
  it('exports one table covering every lane', () => {
    expect(Object.keys(LANE_CONTRACT).sort()).toEqual([...LANES].sort());
    expect(LANE_CONTRACT.hub_code).toMatchObject({ risky: 'no', min_confidence: 0.6, max_hours: 2 });
    expect(LANE_CONTRACT.hub_code_risky.min_confidence).toBe(0.55);
    expect(LANE_CONTRACT.hub_plan.min_confidence).toBe(0.55);
  });
  it.each([
    ['plain, not risky, <= 2 h', base, 'hub_code', 1],
    ['plain, exactly 2 h', { ...base, task_class: 'ui', est_hours: 2 }, 'hub_code', 1],
    ['money, risky, <= 2 h', { ...base, task_class: 'money', risky: true, hits: ['money:title:tien mat'] }, 'hub_code_risky', 1],
    ['integration with an api key', { ...base, task_class: 'integration', risky: true, hits: ['auth:description:api key'] }, 'hub_code_risky', 1],
    ['feature whose risk is money only', { ...base, risky: true, hits: ['money:description:hoa don', 'reason:money'] }, 'hub_code_risky', 1],
    ['feature whose risk is a migrations path', { ...base, risky: true, hits: ['path:migrations/0149_x.sql'] }, 'hub_code_risky', 1],
    ['plain above 2 h', { ...base, est_hours: 9, slices: 5 }, 'hub_plan', 5],
    ['money above 2 h, too few slices', { ...base, task_class: 'money', risky: true, hits: ['money:title:cash'], est_hours: 7, slices: 2 }, 'hub_plan', 4],
    ['plain at the unsure line of the router', { ...base, confidence: 0.6 }, 'hub_code', 1],
    ['plain below it', { ...base, confidence: 0.55 }, 'session', 1],
    ['money at 0.55 (reviewed lane)', { ...base, task_class: 'money', risky: true, hits: ['money:title:tien mat'], confidence: 0.55 }, 'hub_code_risky', 1],
    ['money at 0.5', { ...base, task_class: 'money', risky: true, hits: ['money:title:tien mat'], confidence: 0.5 }, 'session', 1],
    ['data migration of 9 h at 0.55', { ...base, task_class: 'data_migration', risky: true, hits: ['migration:description:bang moi'], confidence: 0.55, est_hours: 9 }, 'hub_plan', 5],
    ['plan below its floor', { ...base, confidence: 0.5, est_hours: 9 }, 'session', 1],
    ['floor from the setting', { ...base, confidence: 0.65, min_confidence: { hub_code: 0.7 } }, 'session', 1],
    ['money whose only auth hit is a sign-in word (RT-1607)', { ...base, task_class: 'money', risky: true, hits: ['money:title:ket', 'auth:title:dang nhap'] }, 'hub_code_risky', 1],
    ['money with a password hit', { ...base, task_class: 'money', risky: true, hits: ['money:title:ket', 'auth:description:mat khau'] }, 'session', 1],
    ['money with a permission hit', { ...base, task_class: 'money', risky: true, hits: ['money:title:ket', 'auth:description:phan quyen'] }, 'session', 1],
    ['data migration with a sign-in word', { ...base, task_class: 'data_migration', risky: true, hits: ['auth:title:dang nhap'] }, 'session', 1],
    ['data migration with RLS (RT-1552)', { ...base, task_class: 'data_migration', risky: true, hits: ['auth:description:rls'], est_hours: 24 }, 'session', 1],
    ['feature with a sign-in word', { ...base, risky: true, hits: ['auth:title:dang nhap'] }, 'session', 1],
    ['one miss of another lane', { ...base, excluded: ['hub_plan' as const] }, 'hub_code', 1],
    ['two misses: a session whatever fits', { ...base, excluded: ['hub_plan' as const, 'hub_code_risky' as const] }, 'session', 1],
    ['miss limit from the setting', { ...base, excluded: ['hub_plan' as const], max_misses: 1 }, 'session', 1],
    ['no estimate', { ...base, est_hours: null }, 'session', 1],
    ['security_auth', { ...base, task_class: 'security_auth', risky: true, hits: ['auth:title:dang nhap'] }, 'session', 1],
    ['infra_ops', { ...base, task_class: 'infra_ops' }, 'session', 1],
    ['investigation', { ...base, task_class: 'investigation' }, 'session', 1],
    ['feature with a sign-in hit', { ...base, risky: true, hits: ['auth:title:mat khau'] }, 'session', 1],
    ['money with production work', { ...base, task_class: 'money', risky: true, hits: ['money:title:refund', 'prod_ops:title:production'] }, 'session', 1],
    ['risky without hits', { ...base, risky: true }, 'session', 1],
    ['needs the iMac', { ...base, requires_imac: true }, 'session', 1],
    ['missed lane excluded', { ...base, excluded: ['hub_code' as const] }, 'session', 1],
  ])('%s -> lane', (_name, input, lane, slices) => {
    expect(laneOf(input)).toMatchObject({ lane, slices });
  });
  it('a sign-in word is only login/sign-in/đăng nhập in the title or description', () => {
    for (const hit of ['auth:title:dang nhap', 'auth:description:login', 'auth:title:sign-in', 'auth:title:log in']) expect(signInWordOnly(hit), hit).toBe(true);
    for (const hit of ['auth:title:mat khau', 'auth:description:rls', 'auth:title:phan quyen', 'auth:description:api key', 'auth:title:otp', 'reason:auth', 'path:src/auth/login.ts', 'money:title:dang nhap']) {
      expect(signInWordOnly(hit), hit).toBe(false);
    }
  });
  it('promotes the class it routes on', () => {
    expect(laneOf({ ...base, risky: true, hits: ['migration:description:cot moi'] })).toMatchObject({ lane: 'hub_code_risky', task_class: 'data_migration' });
  });
});

describe('lane_fit setting (RT-1621)', () => {
  it('defaults when unset, unreadable or expired; values out of range fall back one by one', () => {
    const d = { min_confidence: { hub_code: 0.6, hub_code_risky: 0.55, hub_plan: 0.55 }, max_misses: 2 };
    expect(parseLaneTuning('', NOW)).toMatchObject({ ...d, note: 'default' });
    expect(parseLaneTuning('{oops', NOW)).toMatchObject({ ...d, note: 'unreadable setting: default' });
    expect(parseLaneTuning('[1]', NOW)).toMatchObject(d);
    expect(parseLaneTuning(JSON.stringify({ min_confidence: { hub_code: 0.8 }, until: '2026-11-29T09:00:00Z' }), NOW)).toMatchObject({ ...d, note: 'expired at 2026-11-29T09:00:00Z: default' });
    expect(parseLaneTuning(JSON.stringify({ min_confidence: { hub_code: 0.8, hub_plan: 0.1, hub_code_risky: '0.5' }, max_misses: 99, until: '2026-12-31T00:00:00Z' }), NOW))
      .toEqual({ min_confidence: { hub_code: 0.8, hub_code_risky: 0.55, hub_plan: 0.55 }, max_misses: 5, until: '2026-12-31T00:00:00Z', note: '' });
    expect(parseLaneTuning(JSON.stringify({ max_misses: 0 }), NOW).max_misses).toBe(2);
  });
});

async function setup() {
  const env = testEnv();
  const made = await createRequest(ctxOf(env, PARTNER), { ...FEATURE, title: 'Sổ thu chi tiền mặt theo ca' });
  await approveIfPending(ctxOf(env, OWNER), made.id);
  return { env, id: made.id };
}
const triageRow = async (env: ReturnType<typeof testEnv>, id: number) =>
  env.DB.prepare('SELECT * FROM model_router_triage WHERE request_id = ?').bind(id).first<Record<string, unknown>>();

describe('cron model_router: lane, hours, slices and misses', () => {
  it('stores the lane; the guard turns a feature whose reason touches money into money', async () => {
    const { env, id } = await setup();
    await runModelRouter(env, NOW, fakeClient([{ task_class: 'feature', model: 'sonnet', effort: 'medium', confidence: 0.9, reason: 'Chạm tiền mặt', est_hours: 1.5, slices: 1 }]));
    expect(await triageRow(env, id)).toMatchObject({ task_class: 'money', risky: 1, lane: 'hub_code_risky', est_hours: 1.5, slices: 1 });
    expect(String((await triageRow(env, id))?.risk_hits)).toContain('reason:money');
  });
  it('a miss drops the reading; the next run reads it again with the reason and the lane excluded', async () => {
    const { env, id } = await setup();
    await runModelRouter(env, NOW, fakeClient([{ task_class: 'money', model: 'opus', effort: 'high', confidence: 0.9, reason: 'cash book', est_hours: 2, slices: 1 }]));
    expect((await triageRow(env, id))?.lane).toBe('hub_code_risky');
    await recordRoutingMiss(env, id, 'hub_code_risky', 'cần migration và bảng mới', NOW + HOUR);
    expect(await triageRow(env, id)).toBeNull();
    const misses = await routeMisses(env, [id]);
    expect(misses.get(id)).toEqual([{ lane: 'hub_code_risky', reason: 'cần migration và bảng mới' }]);
    const prior = await env.DB.prepare('SELECT prior FROM route_misses WHERE request_id = ?').bind(id).first<{ prior: string }>();
    expect(JSON.parse(prior!.prior)).toMatchObject({ lane: 'hub_code_risky', task_class: 'money' });
    const client = fakeClient([{ task_class: 'money', model: 'opus', effort: 'high', confidence: 0.9, reason: 'cash book', est_hours: 2, slices: 1 }]);
    await runModelRouter(env, NOW + 2 * HOUR, client);
    expect(client.prompts[0]).toContain('lane hub_code_risky handed it back: cần migration và bảng mới');
    expect((await triageRow(env, id))?.lane).toBe('session');
  });
  it('a miss made before the lane changed (older capability) no longer excludes it or shows in the prompt', async () => {
    const { env, id } = await setup();
    await env.DB.prepare("INSERT INTO route_misses (request_id, lane, reason, prior, created_at) VALUES (?, 'hub_code_risky', 'đụng tiền, cần phiên có thẩm quyền', '', '2026-11-29T09:00:00.000Z')").bind(id).run();
    expect((await env.DB.prepare('SELECT capability FROM route_misses WHERE request_id = ?').bind(id).first<{ capability: number }>())?.capability).toBe(1);
    expect(LANE_CAPABILITY.hub_code_risky).toBeGreaterThan(1);
    expect((await routeMisses(env, [id])).get(id)).toBeUndefined();
    const client = fakeClient([{ task_class: 'money', model: 'opus', effort: 'high', confidence: 0.6, reason: 'cash book', est_hours: 2, slices: 1 }]);
    await runModelRouter(env, NOW, client);
    expect(client.prompts[0]).not.toContain('routing_misses');
    expect((await triageRow(env, id))?.lane).toBe('hub_code_risky');
    await recordRoutingMiss(env, id, 'hub_code_risky', 'thiếu tệp tham chiếu', NOW + HOUR);
    expect((await env.DB.prepare('SELECT capability FROM route_misses WHERE request_id = ? ORDER BY id DESC').bind(id).first<{ capability: number }>())?.capability).toBe(LANE_CAPABILITY.hub_code_risky);
    expect((await routeMisses(env, [id])).get(id)).toEqual([{ lane: 'hub_code_risky', reason: 'thiếu tệp tham chiếu' }]);
  });
  it('reads the confidence floors from the lane_fit setting', async () => {
    const { env, id } = await setup();
    await setSetting(env, LANE_FIT_KEY, JSON.stringify({ min_confidence: { hub_code_risky: 0.8 }, until: '2027-01-01T00:00:00Z' }), new Date(NOW).toISOString());
    await runModelRouter(env, NOW, fakeClient([{ task_class: 'money', model: 'opus', effort: 'high', confidence: 0.6, reason: 'cash book', est_hours: 2, slices: 1 }]));
    expect((await triageRow(env, id))?.lane).toBe('session');
  });
  it('refuses an unknown lane', async () => {
    const { env, id } = await setup();
    await expect(recordRoutingMiss(env, id, 'nowhere' as never, 'x', NOW)).rejects.toThrow(/unknown lane/);
  });
  it('the prompt has no misses section without misses', () => {
    const prompt = routerPrompt({
      code: 'RT-1', project: 'p', type: 'feature', priority: 'normal', severity: '', title: 't', description: 'd', knowledge: '', pre_tier: '',
      pre_risks: '', scope_paths: [], rule: { tier: 'standard', model: 'sonnet', effort: 'medium' }, risk_hits: [],
    });
    expect(prompt).not.toContain('routing_misses');
  });
});
