import { describe, expect, it } from 'vitest';
import { closedSlots, runCloudCost, type CloudLine } from '../src/services/cloudCost';
import type { FlyApi, FlyAppInventory, FlyMachine, PromSample } from '../src/services/cloudCostFly';
import { getCostMonth } from '../src/services/work';
import { OWNER, PARTNER, ctxOf, testEnv } from './d1';

/** The deployment's app map (var CLOUD_COST_CONFIG): the demo app belongs to pad-order, Fly org app-151 is billed. */
const CLOUD_COST_CONFIG = JSON.stringify({ billed_fly_org: 'app-151', app_projects: [['^app-padorder', 'pad-order']] });

const vn = (day: string, hour: number, minute = 0): number =>
  Date.parse(`${day}T${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}:00.000+07:00`);

/** A hand-written Fly: one Acme app with a volume and an IPv4, one machine that ran half of every window. */
function fakeFly(): FlyApi & { calls: number } {
  const apps: FlyAppInventory[] = [{
    name: 'app-padorder-demo', createdAt: '2026-10-01T00:00:00Z',
    volumes: [{ sizeGb: 10, createdAt: '2026-10-01T00:00:00Z' }], ipv4: [{ createdAt: '2026-10-01T00:00:00Z' }],
  }];
  const machine: FlyMachine = { id: 'm1', state: 'started', region: 'sin', cpus: 1, memGb: 1, cpuKind: 'shared', autostop: false };
  const fake = {
    orgs: ['app-151'], calls: 0,
    inventory: async () => apps,
    machines: async () => [machine],
    query: async (_org: string, promql: string): Promise<PromSample[]> => {
      fake.calls += 1;
      return promql.startsWith('count_over_time')
        ? [{ metric: { app: 'app-padorder-demo', instance: 'm1', region: 'sin' }, value: 240 }]
        : [{ metric: { app: 'app-padorder-demo', instance: 'm1' }, value: 2 ** 30 }];
    },
  };
  return fake;
}

async function putStatement(env: ReturnType<typeof testEnv>, month: string, lines: unknown[], closed = false): Promise<void> {
  const payload = JSON.stringify({ month, total_vnd: 0, usd_vnd: 26_000, projects: [], cloud: { source: 'Máy tính chi phí', lines } });
  await env.DB.prepare('INSERT INTO cost_statements (month, payload, total_vnd, closed, generated_at, received_at) VALUES (?, ?, 0, ?, ?, ?)')
    .bind(month, payload, closed ? 1 : 0, '2026-11-02T00:00:00Z', '2026-11-02T00:00:00Z').run();
}

describe('hub measures cloud cost itself (RT-0425)', () => {
  it('lists only the 8-hour windows that have closed', () => {
    expect(closedSlots('2026-11', vn('2026-11-01', 8, 1))).toEqual([]); // still settling
    expect(closedSlots('2026-11', vn('2026-11-01', 8, 10))).toEqual(['2026-11-01T00']);
    expect(closedSlots('2026-11', vn('2026-11-02', 0, 10))).toHaveLength(3);
    expect(closedSlots('2026-10', vn('2026-11-21', 0))).toHaveLength(93); // a whole 31-day month
  });

  it('measures recent windows, estimates old ones, and runs once per window', async () => {
    const env = testEnv({ FLY_METRICS_TOKENS: '{}', CLOUD_COST_CONFIG, PARTNER_NAME: 'Acme' });
    const fly = fakeFly();
    const now = vn('2026-11-15', 0, 10);
    const run = await runCloudCost(env, now, fly);
    expect(run.ran).toBe(true);
    // 42 windows closed: those within 10 days measured, the older ones estimated from today's machine.
    expect((run.measured ?? 0) + (run.estimated ?? 0)).toBe(42);
    expect(run.estimated).toBeGreaterThan(0);
    expect(fly.calls).toBe(2 * (run.measured ?? 0));

    const again = await runCloudCost(env, now + 60_000, fly);
    expect(again.ran).toBe(false);
    const markers = await env.DB.prepare(`SELECT COUNT(*) AS n FROM cloud_usage WHERE app = ''`).first<{ n: number }>();
    expect(markers?.n).toBe(42);
  });

  it('prices machine minutes, volume, IPv4 and Cloudflare, and keeps waived lines waived', async () => {
    const env = testEnv({ FLY_METRICS_TOKENS: '{}', CLOUD_COST_CONFIG, PARTNER_NAME: 'Acme' });
    await putStatement(env, '2026-11', [
      { project: 'Chưa phân loại', item: 'app-padorder-demo — Máy chủ ứng dụng', amount_vnd: 1, charged: false },
      { project: 'Dùng chung', item: 'Cloudflare R2 — lưu trữ', amount_vnd: 5_000, usd: 0.2, charged: true },
    ]);
    const now = vn('2026-11-02', 0, 10);
    await runCloudCost(env, now, fakeFly());
    const row = await env.DB.prepare('SELECT lines, total_usd FROM cloud_costs WHERE month = ?').bind('2026-11').first<{ lines: string; total_usd: number }>();
    const lines = JSON.parse(row!.lines) as CloudLine[];
    const machine = lines.find((l) => l.item === 'app-padorder-demo — Máy chủ ứng dụng')!;
    // 3 windows × 240 min = 12 h of a 1 shared cpu / 1 GB machine in sin: (0.69 + 6) × 1.27 × 12 / 720.
    expect(machine.usd).toBeCloseTo(((0.69 + 6) * 1.27 * 12) / 720, 2);
    expect(machine).toMatchObject({ org: 'acme', project: 'Acme PDA Order', charged: false });
    expect(Math.abs(machine.amount_vnd - machine.usd * 26_000)).toBeLessThan(200); // VND from unrounded USD at the statement's rate
    expect(lines.find((l) => l.item.endsWith('Lưu trữ dữ liệu'))?.charged).toBe(false); // new line: not billed until the calculator says so
    expect(lines.find((l) => l.item.endsWith('Địa chỉ IP cố định'))).toBeDefined();
    expect(lines.find((l) => l.item === 'Cloudflare Workers Paid')).toMatchObject({ charged: true, project: 'Dùng chung', org: 'acme' });
    expect(lines.find((l) => l.item === 'Cloudflare Workers Paid')?.basis).toMatch(/^Gói thuê bao tháng của tài khoản Cloudflare chạy các Worker Acme; /);
    expect(lines.find((l) => l.item.startsWith('Cloudflare R2'))).toMatchObject({ amount_vnd: 5_000 });
    expect(row!.total_usd).toBeGreaterThan(0);
  });

  it('releases the window when Fly fails so the next run retries it', async () => {
    const env = testEnv({ FLY_METRICS_TOKENS: '{}', CLOUD_COST_CONFIG, PARTNER_NAME: 'Acme' });
    const broken = { ...fakeFly(), inventory: async () => { throw new Error('Fly down'); } };
    await expect(runCloudCost(env, vn('2026-11-02', 0, 10), broken)).rejects.toThrow('Fly down');
    expect((await runCloudCost(env, vn('2026-11-02', 0, 20), fakeFly())).ran).toBe(true);
  });

  it('shows the hub figures on the cost page, filtered by organisation', async () => {
    const env = testEnv({ FLY_METRICS_TOKENS: '{}', CLOUD_COST_CONFIG, PARTNER_NAME: 'Acme' });
    await runCloudCost(env, vn('2026-11-02', 0, 10), fakeFly());
    const owner = ctxOf(env, OWNER);
    const all = await getCostMonth(owner, '2026-11', null);
    expect(all.cloud_measured_at).not.toBeNull();
    expect(all.model.cloud.source).toContain('Hub đo trực tiếp');
    expect(all.model.cloud.lines.length).toBeGreaterThan(0);
    expect((await getCostMonth(owner, '2026-11', 'sr')).model.cloud.lines).toEqual([]);
    expect((await getCostMonth(owner, '2026-11', 'acme')).model.cloud.lines.length).toBe(all.model.cloud.lines.length);
    // A partner always sees its own organisation's lines.
    expect((await getCostMonth(ctxOf(env, PARTNER), '2026-11')).model.cloud.lines.every((l) => (l as CloudLine).org === 'acme')).toBe(true);
  });

  it('a closed month keeps the figures it was billed with', async () => {
    const env = testEnv({ FLY_METRICS_TOKENS: '{}', CLOUD_COST_CONFIG, PARTNER_NAME: 'Acme' });
    await putStatement(env, '2026-11', [{ project: 'Acme PDA Order', item: 'Đã chốt', amount_vnd: 100, charged: true }], true);
    await runCloudCost(env, vn('2026-11-02', 0, 10), fakeFly());
    const month = await getCostMonth(ctxOf(env, OWNER), '2026-11', null);
    expect(month.cloud_measured_at).toBeNull();
    expect(month.model.cloud.lines.map((l) => l.item)).toEqual(['Đã chốt']);
  });
});
