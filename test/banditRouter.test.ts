import { readFileSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { callTool } from '../src/mcp/tools';
import {
  armsFor, banditRoute, banditSettings, relevance, scoreArms, setBanditSettings, SETTING_STARTED,
  type BanditInput, type LearnRow,
} from '../src/services/banditRouter';
import { createRequest } from '../src/services/requests';
import { getSetting, setSetting } from '../src/services/settings';
import { floorLocked, routeAndRecord, routeWork, type RouteInput, type WorkEffort, type WorkModel, type WorkRoute } from '../src/services/workRouting';
import { AGENT, FEATURE, OWNER, PARTNER, VIEWER, ctxOf, testEnv } from './d1';

/** RT-1045 (ADR 0135): bandit routing on top of routeWork(). */

const NOW = Date.now();
const HOUR = 3600_000;
const MODEL_RANK: WorkModel[] = ['haiku', 'sonnet', 'opus', 'fable'];
const EFFORT_RANK: WorkEffort[] = ['low', 'medium', 'high', 'xhigh'];

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

async function setup(overrides: Record<string, string> = {}) {
  const env = testEnv({ FILE_LINK_SECRET: 'test-secret', ...overrides } as never);
  (env.DB as unknown as { raw: DatabaseSync }).raw.exec(readFileSync(new URL('../migrations/0122_bandit_router.sql', import.meta.url), 'utf8'));
  const made = await createRequest(ctxOf(env, PARTNER), { ...FEATURE, title: 'Yêu cầu cho bandit' });
  return { env, id: made.id };
}
type Env = Awaited<ReturnType<typeof setup>>['env'];

interface Seed { model: WorkModel; effort: WorkEffort; outcome: string; cost: number; n?: number; tier?: string; rework?: number; failed?: number; settledHoursAgo?: number }
/** Ledger rows (what dispatch_outcomes holds after RT-1043) for the bandit to learn from. */
async function seed(env: Env, id: number, rows: Seed[], project = 'pad-order') {
  for (const r of rows) {
    for (let i = 0; i < (r.n ?? 1); i += 1) {
      await env.DB.prepare(
        `INSERT INTO dispatch_outcomes (request_id, project_id, account, session, tier, model, effort, reviewer, granted_at, settled_at, outcome, cost_usd, rework, failed_rounds)
         VALUES (?, ?, 'account-1', 'lead', ?, ?, ?, 'sonnet', ?, ?, ?, ?, ?, ?)`,
      ).bind(id, project, r.tier ?? 'standard', r.model, r.effort, new Date(NOW - 12 * HOUR).toISOString(), new Date(NOW - (r.settledHoursAgo ?? 10) * HOUR).toISOString(),
        r.outcome, r.cost, r.rework ?? 0, r.failed ?? 0).run();
    }
  }
}

const STANDARD_INPUT: RouteInput = { title: 'Thêm cột ngày tạo vào danh sách', type: 'feature', priority: 'normal' };
function inputFor(env: Env, id: number, route: WorkRoute, routeInput: RouteInput, account = 'account-1'): BanditInput {
  void env;
  return { base: route, request_id: id, project_id: 'pad-order', req_type: routeInput.type ?? 'feature', pre_tier: routeInput.triage_tier ?? '', module: 'src/services', account, locked: floorLocked(route, routeInput) };
}
const decisions = async (env: Env) => (await env.DB.prepare('SELECT * FROM bandit_decisions ORDER BY id').all<Record<string, unknown>>()).results;

describe('bandit picks and learns from the ledger (criterion 1)', () => {
  it('moves to the arm the ledger shows cheapest per first-accepted request, and the reason lists the per-arm scores', async () => {
    const { env, id } = await setup();
    await setSetting(env, 'bandit.explore', '0', new Date(NOW).toISOString());
    const base = routeWork(STANDARD_INPUT);
    expect(base).toMatchObject({ tier: 'standard', model: 'sonnet', effort: 'medium' });
    const input = inputFor(env, id, base, STANDARD_INPUT);
    expect(input.locked).toBe(false);
    // The ledger: every allowed arm has been tried; only sonnet/low is cheap and accepted, the rest cost more and come back.
    const arms = armsFor(base, false, ['haiku', 'sonnet', 'opus']);
    await seed(env, id, arms.map((a) => (a.model === 'sonnet' && a.effort === 'low'
      ? { ...a, outcome: 'delivered', cost: 0.5, n: 12 } : { ...a, outcome: 'returned', cost: 2, n: 12 })));

    const picks = new Map<string, number>();
    let reason = '';
    for (let seedNo = 1; seedNo <= 40; seedNo += 1) {
      const route = await banditRoute(env, input, NOW, mulberry32(seedNo));
      picks.set(`${route.model}/${route.effort}`, (picks.get(`${route.model}/${route.effort}`) ?? 0) + 1);
      reason = route.reason;
      expect(route.reviewer).toBe(base.reviewer);
      expect(route.tier).toBe(base.tier);
    }
    expect(picks.get('sonnet/low')).toBeGreaterThanOrEqual(36);
    expect(reason).toContain('bandit thompson chose sonnet/low');
    for (const arm of arms) expect(reason).toContain(`${arm.model}/${arm.effort} est $`);
    expect(reason.startsWith(base.reason)).toBe(true);
    const rows = await decisions(env);
    expect(rows).toHaveLength(40);
    expect(rows[0]).toMatchObject({ request_id: id, project_id: 'pad-order', req_type: 'feature', module: 'src/services', account: 'account-1', tier: 'standard', rule_model: 'sonnet', rule_effort: 'medium', locked: 0 });
  });

  it('with an empty ledger and explore 0 gives exactly the rule model and effort, for several contexts', async () => {
    const { env, id } = await setup();
    await setSetting(env, 'bandit.explore', '0', new Date(NOW).toISOString());
    const inputs: RouteInput[] = [
      STANDARD_INPUT, { title: 'Sửa chính tả', type: 'change', triage_tier: 'simple' }, { title: 'Thêm bộ lọc theo ngày', type: 'feature', triage_tier: 'standard' },
      { title: 'Lỗi hiển thị', type: 'bug', triage_tier: 'standard' }, { title: 'Update README', type: 'change' },
    ];
    for (const routeInput of inputs) {
      const base = routeWork(routeInput);
      for (let seedNo = 1; seedNo <= 25; seedNo += 1) {
        const route = await banditRoute(env, { ...inputFor(env, id, base, routeInput), module: seedNo % 2 ? 'src/a' : '' }, NOW, mulberry32(seedNo));
        expect(route).toMatchObject({ tier: base.tier, model: base.model, effort: base.effort, reviewer: base.reviewer, lead_may_do: base.lead_may_do });
        expect(route.reason.startsWith(base.reason)).toBe(true);
      }
    }
  });

  it('an arm with fewer than 5 observations is tried only through exploration', async () => {
    const { env, id } = await setup();
    await setSetting(env, 'bandit.explore', '0', new Date(NOW).toISOString());
    const base = routeWork(STANDARD_INPUT);
    // haiku/low looks perfect but has 3 rows only (weight 0.65 each, under 5): the rule's arm stays.
    await seed(env, id, [{ model: 'haiku', effort: 'low', outcome: 'delivered', cost: 0.01, n: 3 }]);
    for (let seedNo = 1; seedNo <= 20; seedNo += 1) {
      const route = await banditRoute(env, inputFor(env, id, base, STANDARD_INPUT), NOW, mulberry32(seedNo));
      expect([route.model, route.effort]).toEqual([base.model, base.effort]);
    }
  });

  it('does not learn from open, parked, unmeasured (cost 0) or just-delivered rows, and does not count failures as free', async () => {
    const { env, id } = await setup();
    await setSetting(env, 'bandit.explore', '0', new Date(NOW).toISOString());
    await seed(env, id, [
      { model: 'haiku', effort: 'low', outcome: 'delivered', cost: 0, n: 5 }, // usage link not landed: cost unknown, not free
      { model: 'haiku', effort: 'low', outcome: 'open', cost: 1, n: 5 },
      { model: 'haiku', effort: 'low', outcome: 'parked', cost: 1, n: 5 },
      { model: 'haiku', effort: 'low', outcome: 'delivered', cost: 1, n: 5, settledHoursAgo: 1 }, // inside the rework grace: not a result yet
      { model: 'haiku', effort: 'low', outcome: 'delivered', cost: 1, n: 5, tier: 'hard' }, // another tier
    ]);
    const base = routeWork(STANDARD_INPUT);
    const route = await banditRoute(env, inputFor(env, id, base, STANDARD_INPUT), NOW, mulberry32(3));
    expect(route.reason).toMatch(/haiku\/low est \$[\d.]+ draw \$[\d.]+ n 0\.0/);
  });

  it('counts a delivered row as accepted only without a failed review round and without rework', () => {
    const arms = [{ model: 'sonnet', effort: 'medium' }, { model: 'sonnet', effort: 'high' }] as const;
    const ctx = { project_id: 'pad-order', req_type: 'feature', pre_tier: '', module: '' };
    const row = (effort: string, over: Partial<LearnRow>): LearnRow => ({ ...ctx, model: 'sonnet', effort, outcome: 'delivered', cost_usd: 1, rework: 0, failed_rounds: 0, ...over });
    const rows = [
      ...Array.from({ length: 10 }, () => row('medium', {})),
      ...Array.from({ length: 5 }, () => row('high', { rework: 1 })), ...Array.from({ length: 5 }, () => row('high', { failed_rounds: 1 })),
    ];
    const scored = scoreArms([...arms], { model: 'sonnet', effort: 'medium' }, ctx, rows, mulberry32(1));
    const [medium, high] = scored;
    expect(medium!.estimate).toBeLessThan(high!.estimate);
    expect(medium!.n).toBeCloseTo(10 * relevance(rows[0]!, ctx), 5);
  });

  it('weights a row by how much of the context it shares', () => {
    const ctx = { project_id: 'p', req_type: 'bug', pre_tier: 'standard', module: 'src/a' };
    expect(relevance({ ...ctx }, ctx)).toBeCloseTo(1, 5);
    expect(relevance({ project_id: 'q', req_type: '', pre_tier: '', module: '' }, ctx)).toBeCloseTo(0.2, 5); // a ledger row from before the bandit, another project
    expect(relevance({ project_id: 'p', req_type: '', pre_tier: '', module: '' }, ctx)).toBeCloseTo(0.5, 5);
    expect(relevance({ project_id: 'p', req_type: '', pre_tier: '', module: '' }, { ...ctx, pre_tier: '' })).toBeCloseTo(0.5, 5); // two empty pre-review tiers are no evidence
  });
});

describe('the floor is never lowered (criterion 2)', () => {
  const locked: Array<[string, RouteInput]> = [
    ['hard tier', { title: 'Đổi lịch chạy', type: 'feature', triage_tier: 'hard' }],
    ['critical tier (money title + hard)', { title: 'Hoàn tiền khi huỷ đơn', type: 'feature', triage_tier: 'hard' }],
    ['frontier tier', { title: 'Payment webhook down', type: 'bug', severity: 'blocker', triage_tier: 'hard', frontier_ok: true }],
    ['money title with no triage (Sonnet builds, Opus reviews)', { title: 'Hoàn tiền khi huỷ đơn', type: 'feature' }],
    ['security text in the description', { title: 'Thêm bộ lọc', description: 'Lọc theo mật khẩu và phân quyền', type: 'feature', triage_tier: 'standard' }],
    ['legal text', { title: 'Cập nhật hợp đồng mẫu', type: 'change', triage_tier: 'standard' }],
    ['compliance concern', { title: 'Thêm bộ lọc', type: 'feature', triage_tier: 'standard', compliance: 'risk' }],
    ['severe bug', { title: 'Lỗi đăng nhập', type: 'bug', severity: 'critical', triage_tier: 'standard' }],
    ['wider security word (token)', { title: 'Làm mới token hết hạn', type: 'feature', triage_tier: 'standard' }],
    ['wider money word (giá)', { title: 'Hiển thị giá theo ca', type: 'feature', triage_tier: 'standard' }],
    ['permission in the description', { title: 'Thêm bộ lọc', description: 'Chỉ hiện khi có permission xem báo cáo', type: 'feature', triage_tier: 'standard' }],
    ['title only: Sửa lỗi đăng nhập', { title: 'Sửa lỗi đăng nhập', type: 'feature', triage_tier: 'standard' }],
    ['title only: Add OAuth login', { title: 'Add OAuth login', type: 'feature', triage_tier: 'standard' }],
    ['title only: Rotate API key secret', { title: 'Rotate API key secret', type: 'feature', triage_tier: 'standard' }],
    ['title only: Fix session cookie expiry', { title: 'Fix session cookie expiry', type: 'feature', triage_tier: 'standard' }],
    ['title only: Fix discount total at checkout', { title: 'Fix discount total at checkout', type: 'feature', triage_tier: 'standard' }],
    ['title only: Update pricing page', { title: 'Update pricing page', type: 'feature', triage_tier: 'standard' }],
    ['title only: Tính phí vận chuyển', { title: 'Tính phí vận chuyển', type: 'feature', triage_tier: 'standard' }],
    ['title only: Đổi số dư ví', { title: 'Đổi số dư ví', type: 'feature', triage_tier: 'standard' }],
    ['title only: Change payroll export', { title: 'Change payroll export', type: 'feature', triage_tier: 'standard' }],
    ['title only: Export customer emails CSV', { title: 'Export customer emails CSV', type: 'feature', triage_tier: 'standard' }],
    ['title only: Add privacy consent banner', { title: 'Add privacy consent banner', type: 'feature', triage_tier: 'standard' }],
    ['title only: Sua loi dang nhap', { title: 'Sua loi dang nhap', type: 'feature', triage_tier: 'standard' }],
    ['title only: Doi so du vi', { title: 'Doi so du vi', type: 'feature', triage_tier: 'standard' }],
    ['title only: Tinh phi van chuyen', { title: 'Tinh phi van chuyen', type: 'feature', triage_tier: 'standard' }],
    ['title only: Fix VAT rounding', { title: 'Fix VAT rounding', type: 'feature', triage_tier: 'standard' }],
    ['title only: Fix currency conversion', { title: 'Fix currency conversion', type: 'feature', triage_tier: 'standard' }],
    ['title only: Fix bank transfer', { title: 'Fix bank transfer', type: 'feature', triage_tier: 'standard' }],
    ['title only: Money transfer', { title: 'Money transfer', type: 'feature', triage_tier: 'standard' }],
    ['title only: Credit card form', { title: 'Credit card form', type: 'feature', triage_tier: 'standard' }],
    ['title only: Mask card numbers', { title: 'Mask card numbers', type: 'feature', triage_tier: 'standard' }],
    ['title only: Stripe integration', { title: 'Stripe integration', type: 'feature', triage_tier: 'standard' }],
    ['title only: Webhook signature verify', { title: 'Webhook signature verify', type: 'feature', triage_tier: 'standard' }],
    ['title only: Patch CVE in deps', { title: 'Patch CVE in deps', type: 'feature', triage_tier: 'standard' }],
    ['title only: Admin panel access', { title: 'Admin panel access', type: 'feature', triage_tier: 'standard' }],
    ['title only: Delete user account', { title: 'Delete user account', type: 'feature', triage_tier: 'standard' }],
    ['title only: Terms of service update', { title: 'Terms of service update', type: 'feature', triage_tier: 'standard' }],
    ['title only: Loyalty points calc', { title: 'Loyalty points calc', type: 'feature', triage_tier: 'standard' }],
    ['title only: Chiết khấu đơn hàng', { title: 'Chiết khấu đơn hàng', type: 'feature', triage_tier: 'standard' }],
    ['title only: Cước vận chuyển', { title: 'Cước vận chuyển', type: 'feature', triage_tier: 'standard' }],
    ['title only: Điểm thưởng', { title: 'Điểm thưởng', type: 'feature', triage_tier: 'standard' }],
    ['title only: Xuất danh sách người dùng', { title: 'Xuất danh sách người dùng', type: 'feature', triage_tier: 'standard' }],
    ['title only: Thêm chuyển khoản ngân hàng', { title: 'Thêm chuyển khoản ngân hàng', type: 'feature', triage_tier: 'standard' }],
    ['title only: Sửa lỗi ngan hang', { title: 'Sửa lỗi ngan hang', type: 'feature', triage_tier: 'standard' }],
    ['title only: Lưu chuyen khoan', { title: 'Lưu chuyen khoan', type: 'feature', triage_tier: 'standard' }],
    ['title only: Xuất danh sách người dùng', { title: 'Xuất danh sách người dùng', type: 'feature', triage_tier: 'standard' }],
    ['risks written by the pre-review', { title: 'Thêm bộ lọc', type: 'feature', triage_tier: 'standard', risks: 'Có thể lộ dữ liệu giữa các chi nhánh' }],
  ];

  it('never routes below the rule model or effort, over many seeds, explore rate 0 and 1, with a ledger that rewards the cheapest arms', async () => {
    const { env, id } = await setup({ ROUTINE_MODELS: 'sonnet,opus,fable' });
    const seededTiers = new Set<string>();
    for (const [name, routeInput] of locked) {
      const base = routeWork(routeInput);
      const input = inputFor(env, id, base, routeInput);
      expect(input.locked, name).toBe(true);
      // The cheapest arms of every tier look wonderful in the ledger: the floor must still hold.
      if (!seededTiers.has(base.tier)) {
        seededTiers.add(base.tier);
        await seed(env, id, [{ model: 'haiku', effort: 'low', outcome: 'delivered', cost: 0.01, n: 30, tier: base.tier }, { model: 'sonnet', effort: 'low', outcome: 'delivered', cost: 0.05, n: 30, tier: base.tier }]);
      }
      for (const explore of ['0', '1']) {
        await setSetting(env, 'bandit.explore', explore, new Date(NOW).toISOString());
        for (let seedNo = 1; seedNo <= 15; seedNo += 1) {
          const route = await banditRoute(env, input, NOW, mulberry32(seedNo * 7919));
          expect(MODEL_RANK.indexOf(route.model), `${name} seed ${seedNo} model`).toBeGreaterThanOrEqual(MODEL_RANK.indexOf(base.model));
          expect(EFFORT_RANK.indexOf(route.effort), `${name} seed ${seedNo} effort`).toBeGreaterThanOrEqual(EFFORT_RANK.indexOf(base.effort));
          expect(route.reviewer).toBe(base.reviewer);
          expect(route.tier).toBe(base.tier);
        }
      }
    }
    expect((await decisions(env)).every((d) => d.locked === 1)).toBe(true);
  });

  it('locks every tier and signal of the rule in floorLocked, and leaves plain standard and light work open', () => {
    for (const [name, routeInput] of locked) expect(floorLocked(routeWork(routeInput), routeInput), name).toBe(true);
    expect(floorLocked(routeWork(STANDARD_INPUT), STANDARD_INPUT)).toBe(false);
    for (const title of ['Thêm cột ngày tạo', 'Sửa bố cục trang chủ', 'Add feedback form field', 'Thêm cột số lượng', 'Cải tiến giao diện', 'Sửa luồng xử lý', 'Thêm giá trị mặc định', 'Thêm vì lý do', 'Thêm cuộc họp vào lịch', 'Add cardinal direction label', 'Cải thiện giao diện người dùng', 'Them gia tri mac dinh']) expect(floorLocked(routeWork({ title, type: 'feature', triage_tier: 'standard' }), { title, type: 'feature', triage_tier: 'standard' }), title).toBe(false);
    const light: RouteInput = { title: 'Sửa chính tả', type: 'change', triage_tier: 'simple' };
    expect(floorLocked(routeWork(light), light)).toBe(false);
    expect(floorLocked(routeWork(STANDARD_INPUT), STANDARD_INPUT, true)).toBe(true); // elevated-risk project
  });

  it('end to end through routeAndRecord: a money request is never lowered, and the recorded route is the one used', async () => {
    const { env, id } = await setup();
    await env.DB.prepare("UPDATE requests SET title = 'Hoàn tiền khi khách huỷ lịch', claim_account = 'account-1' WHERE id = ?").bind(id).run();
    await setSetting(env, 'bandit.explore', '1', new Date(NOW).toISOString());
    const request = await env.DB.prepare('SELECT * FROM requests WHERE id = ?').bind(id).first<Record<string, unknown>>();
    for (let i = 0; i < 25; i += 1) {
      const route = await routeAndRecord(env, request!, NOW + i);
      expect(MODEL_RANK.indexOf(route.model)).toBeGreaterThanOrEqual(MODEL_RANK.indexOf('sonnet'));
      expect(EFFORT_RANK.indexOf(route.effort)).toBeGreaterThanOrEqual(EFFORT_RANK.indexOf('medium'));
      expect(route.reviewer).toBe('opus');
      const stored = await env.DB.prepare('SELECT model, effort FROM work_routes WHERE request_id = ?').bind(id).first<{ model: string; effort: string }>();
      expect(stored).toEqual({ model: route.model, effort: route.effort });
    }
  });
});

describe('only models the account has a lane for (criterion 3)', () => {
  it('never picks a model outside the account lane, for any seed', async () => {
    const { env, id } = await setup(); // account-3 is a Pro plan by default: Sonnet only (haiku implied)
    await setSetting(env, 'bandit.explore', '1', new Date(NOW).toISOString());
    const base = routeWork(STANDARD_INPUT);
    const seen = new Set<string>();
    for (let seedNo = 1; seedNo <= 120; seedNo += 1) {
      const route = await banditRoute(env, inputFor(env, id, base, STANDARD_INPUT, 'account-3'), NOW, mulberry32(seedNo));
      seen.add(route.model);
    }
    expect([...seen].every((m) => m === 'haiku' || m === 'sonnet')).toBe(true);
    expect(seen.has('sonnet')).toBe(true);
    expect(armsFor(base, false, ['haiku', 'sonnet']).some((a) => a.model === 'opus')).toBe(false);
  });

  it('stands aside (rule route, recorded) when the account has no lane for any arm: no account, unknown account, or reviewer model missing', async () => {
    const { env, id } = await setup({ ROUTINE_MODELS_2: 'opus' });
    const critical = routeWork({ title: 'Hoàn tiền khi huỷ đơn', type: 'feature', triage_tier: 'hard' });
    const hard: RouteInput = { title: 'Hoàn tiền khi huỷ đơn', type: 'feature', triage_tier: 'hard' };
    expect(await banditRoute(env, inputFor(env, id, critical, hard, 'account-3'), NOW, mulberry32(1))).toBe(critical); // Sonnet-only: no Opus arm
    expect(await banditRoute(env, inputFor(env, id, critical, hard, ''), NOW, mulberry32(1))).toBe(critical);
    expect(await banditRoute(env, inputFor(env, id, critical, hard, 'account-9'), NOW, mulberry32(1))).toBe(critical);
    const base = routeWork(STANDARD_INPUT); // standard needs a Sonnet reviewer, account-2 has Opus only
    expect(await banditRoute(env, inputFor(env, id, base, STANDARD_INPUT, 'account-2'), NOW, mulberry32(1))).toBe(base);
    expect((await decisions(env)).map((d) => d.mode)).toEqual(['rule', 'rule', 'rule', 'rule']);
  });
});

describe('switch off and runtime settings (criterion 4)', () => {
  it('bandit.enabled=false gives exactly the rule route, writes nothing and stamps no start', async () => {
    const { env, id } = await setup();
    await setSetting(env, 'bandit.enabled', 'false', new Date(NOW).toISOString());
    await seed(env, id, [{ model: 'sonnet', effort: 'low', outcome: 'delivered', cost: 0.1, n: 20 }]);
    const base = routeWork(STANDARD_INPUT);
    for (let seedNo = 1; seedNo <= 30; seedNo += 1) {
      expect(await banditRoute(env, inputFor(env, id, base, STANDARD_INPUT), NOW, mulberry32(seedNo))).toBe(base);
    }
    await env.DB.prepare("UPDATE requests SET claim_account = 'account-1' WHERE id = ?").bind(id).run();
    const request = await env.DB.prepare('SELECT * FROM requests WHERE id = ?').bind(id).first<Record<string, unknown>>();
    const routed = await routeAndRecord(env, request!, NOW);
    expect(routed).toEqual(routeWork({ title: String(request!.title), description: String(request!.description), type: String(request!.type), priority: String(request!.priority), severity: null }));
    expect(await decisions(env)).toHaveLength(0);
    expect(await getSetting(env, SETTING_STARTED)).toBe('');
  });

  it('defaults to enabled with explore 0.1, and a bad stored value never widens the bandit', async () => {
    const { env } = await setup();
    expect(await banditSettings(env)).toEqual({ enabled: true, explore: 0.1, started_at: '' });
    await setSetting(env, 'bandit.explore', '7', 'x');
    expect((await banditSettings(env)).explore).toBe(0.1);
    await setSetting(env, 'bandit.enabled', 'maybe', 'x');
    expect((await banditSettings(env)).enabled).toBe(false);
  });

  it('the exploration rate is a runtime setting, validated, owner only', async () => {
    const { env, id } = await setup();
    const owner = ctxOf(env, OWNER);
    for (const bad of [-0.1, 1.5, Number.NaN, '0.5']) await expect(setBanditSettings(owner, { explore: bad })).rejects.toMatchObject({ code: 'INVALID' });
    await expect(setBanditSettings(owner, { enabled: 'yes' })).rejects.toMatchObject({ code: 'INVALID' });
    await expect(setBanditSettings(ctxOf(env, PARTNER), { explore: 0.5 })).rejects.toMatchObject({ status: 403 });
    const base = routeWork(STANDARD_INPUT);
    const input = inputFor(env, id, base, STANDARD_INPUT);

    expect((await setBanditSettings(owner, { explore: 0 }, NOW)).explore).toBe(0);
    for (let seedNo = 1; seedNo <= 30; seedNo += 1) expect((await banditRoute(env, input, NOW, mulberry32(seedNo))).reason).toContain('bandit thompson');
    expect((await setBanditSettings(owner, { explore: 1 }, NOW)).explore).toBe(1);
    const chosen = new Set<string>();
    for (let seedNo = 1; seedNo <= 60; seedNo += 1) {
      const route = await banditRoute(env, input, NOW, mulberry32(seedNo));
      expect(route.reason).toContain('bandit explore');
      chosen.add(`${route.model}/${route.effort}`);
    }
    expect(chosen.size).toBeGreaterThan(3);
    expect((await setBanditSettings(ctxOf(env, AGENT), { explore: 0.25 }, NOW)).explore).toBe(0.25);
  });

  it('stamps bandit.started_at when first enabled and keeps it across off and on', async () => {
    const { env, id } = await setup();
    const owner = ctxOf(env, OWNER);
    expect(await getSetting(env, SETTING_STARTED)).toBe('');
    const base = routeWork(STANDARD_INPUT);
    await banditRoute(env, inputFor(env, id, base, STANDARD_INPUT, ''), NOW, mulberry32(1)); // even a decision that stands aside stamps it
    expect(await getSetting(env, SETTING_STARTED)).toBe(new Date(NOW).toISOString());
    await setBanditSettings(owner, { enabled: false }, NOW + HOUR);
    await setBanditSettings(owner, { enabled: true }, NOW + 2 * HOUR);
    await banditRoute(env, inputFor(env, id, base, STANDARD_INPUT), NOW + 3 * HOUR, mulberry32(2));
    expect(await getSetting(env, SETTING_STARTED)).toBe(new Date(NOW).toISOString());
  });
});

describe('cost per first-accepted request report (criterion 5)', () => {
  it('get_bandit_report gives cost per first-accepted request by model, before vs after the start, via MCP; staff only', async () => {
    const { env, id } = await setup();
    // Older than the ledger's 14-day cost refresh window, so the report's own refresh leaves these hand-written costs alone.
    const startedAt = new Date(NOW - 20 * 24 * HOUR).toISOString();
    await setSetting(env, SETTING_STARTED, startedAt, startedAt);
    const insert = async (daysAgo: number, model: string, outcome: string, cost: number, over: { rework?: number; failed?: number; settledHoursAgo?: number } = {}) => {
      const granted = NOW - daysAgo * 24 * HOUR;
      await env.DB.prepare(
        `INSERT INTO dispatch_outcomes (request_id, project_id, account, tier, model, effort, reviewer, granted_at, settled_at, outcome, cost_usd, rework, failed_rounds)
         VALUES (?, 'pad-order', 'account-1', 'standard', ?, 'medium', 'sonnet', ?, ?, ?, ?, ?, ?)`,
      ).bind(id, model, new Date(granted).toISOString(), new Date(over.settledHoursAgo !== undefined ? NOW - over.settledHoursAgo * HOUR : granted + HOUR).toISOString(), outcome, cost, over.rework ?? 0, over.failed ?? 0).run();
    };
    // Before the start: sonnet 3 decided (2 accepted, 1 reopened) costing 1 + 1 + 4 = 6 -> 3.00 per accepted; opus 1 accepted at 5.
    await insert(30, 'sonnet', 'delivered', 1); await insert(30, 'sonnet', 'delivered', 1); await insert(30, 'sonnet', 'delivered', 4, { rework: 1 });
    await insert(31, 'opus', 'delivered', 5);
    // After: sonnet 2 accepted costing 1 + 1 (a 0.00 row and a fresh delivery are not counted); opus 1 failed round (cost counts, not accepted) + 1 returned.
    await insert(17, 'sonnet', 'delivered', 1); await insert(17, 'sonnet', 'delivered', 1);
    await insert(17, 'sonnet', 'delivered', 0); // usage link not landed
    await insert(17, 'sonnet', 'delivered', 3, { settledHoursAgo: 1 }); // still inside the rework grace
    await insert(17, 'opus', 'delivered', 6, { failed: 1 }); await insert(17, 'opus', 'returned', 2);
    // The bandit chose all of these (a thompson decision just before the grant); `after` counts only such hand-overs.
    const decide = (requestId: number, mode: string) => env.DB.prepare(
      `INSERT INTO bandit_decisions (request_id, project_id, tier, rule_model, rule_effort, model, effort, mode, decided_at) VALUES (?, 'pad-order', 'standard', 'sonnet', 'medium', 'sonnet', 'medium', ?, ?)`,
    ).bind(requestId, mode, new Date(NOW - 17 * 24 * HOUR - 1000).toISOString()).run();
    await decide(id, 'thompson');
    // A request the rule routed (mode rule) is in the ledger after the start but not in `after`.
    const other = await createRequest(ctxOf(env, PARTNER), { ...FEATURE, title: 'Yêu cầu theo quy tắc' });
    await decide(other.id, 'rule');
    // A thompson decision from days before this grant (an earlier hand-over) is not the decision of this one: the grant is not counted.
    const stale = await createRequest(ctxOf(env, PARTNER), { ...FEATURE, title: 'Yêu cầu giao lại' });
    await env.DB.prepare(
      `INSERT INTO bandit_decisions (request_id, project_id, tier, rule_model, rule_effort, model, effort, mode, decided_at) VALUES (?, 'pad-order', 'standard', 'sonnet', 'medium', 'sonnet', 'medium', 'thompson', ?)`,
    ).bind(stale.id, new Date(NOW - 20 * 24 * HOUR).toISOString()).run();
    await env.DB.prepare(
      `INSERT INTO dispatch_outcomes (request_id, project_id, account, tier, model, effort, reviewer, granted_at, settled_at, outcome, cost_usd) VALUES (?, 'pad-order', 'account-1', 'standard', 'sonnet', 'medium', 'sonnet', ?, ?, 'delivered', 7)`,
    ).bind(stale.id, new Date(NOW - 17 * 24 * HOUR).toISOString(), new Date(NOW - 17 * 24 * HOUR + HOUR).toISOString()).run();
    await env.DB.prepare(
      `INSERT INTO dispatch_outcomes (request_id, project_id, account, tier, model, effort, reviewer, granted_at, settled_at, outcome, cost_usd) VALUES (?, 'pad-order', 'account-1', 'standard', 'sonnet', 'medium', 'sonnet', ?, ?, 'delivered', 9)`,
    ).bind(other.id, new Date(NOW - 17 * 24 * HOUR).toISOString(), new Date(NOW - 17 * 24 * HOUR + HOUR).toISOString()).run();

    const viaMcp = await callTool(env, ctxOf(env, AGENT), 'get_bandit_report', { days: 90 });
    expect(viaMcp.isError).toBeFalsy();
    const report = JSON.parse((viaMcp.content[0] as { text: string }).text) as {
      enabled: boolean; explore: number; bandit_started_at: string;
      before: Array<{ model: string; first_accepted: number; cost_usd: number; cost_per_first_accepted_usd: number | null }>;
      after: Array<{ model: string; first_accepted: number; cost_usd: number; cost_per_first_accepted_usd: number | null; unmeasured: number; pending: number }>;
    };
    expect(report).toMatchObject({ enabled: true, explore: 0.1, bandit_started_at: startedAt });
    expect(report.before).toEqual([
      expect.objectContaining({ model: 'opus', first_accepted: 1, cost_usd: 5, cost_per_first_accepted_usd: 5 }),
      expect.objectContaining({ model: 'sonnet', first_accepted: 2, cost_usd: 6, cost_per_first_accepted_usd: 3 }),
    ]);
    expect(report.after).toEqual([
      expect.objectContaining({ model: 'opus', first_accepted: 0, cost_usd: 8, cost_per_first_accepted_usd: null }),
      expect.objectContaining({ model: 'sonnet', first_accepted: 2, cost_usd: 2, cost_per_first_accepted_usd: 1, unmeasured: 1, pending: 1 }),
    ]);
    expect((await callTool(env, ctxOf(env, VIEWER), 'get_bandit_report', {})).isError).toBe(true);
    expect((await callTool(env, ctxOf(env, PARTNER), 'set_bandit_routing', { enabled: false })).isError).toBe(true);
    const set = await callTool(env, ctxOf(env, OWNER), 'set_bandit_routing', { enabled: false, explore: 0.3 });
    expect(JSON.parse((set.content[0] as { text: string }).text)).toMatchObject({ enabled: false, explore: 0.3 });
  });
});
