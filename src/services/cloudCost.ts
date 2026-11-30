import { billedOrg, cloudCostConfig, partnerName } from '../deployment';
import type { Env } from '../env';
import type { StatementIn, StatementLineIn } from './costModel';
import { flyApi, type FlyApi, type FlyAppInventory, type FlyMachine } from './cloudCostFly';
import { rollupSlot } from './costRollup';
import { getSetting, setSetting } from './settings';

/**
 * The hub measures the month's Fly cloud cost itself, every 8 hours (RT-0425), instead of waiting for the SR Cost
 * Calculator on the iMac. Each completed 8-hour window is measured once: the running minutes of every machine come
 * from Fly's own metrics (a machine reports memory only while it runs, so each minute with a sample is a billed
 * minute; destroyed machines count too). Fly keeps metrics about 11 days, so windows older than that are estimated
 * from today's machines (a started, always-on machine ran the whole window) and marked as estimates. Volumes and
 * dedicated IPv4 addresses accrue from their creation date. Prices match the calculator's published Fly list prices.
 * Whether a line is billed is carried from the latest statement, so lines covered by a package stay waived and a new
 * app is never billed until the owner's calculator says so.
 */

export const FLY_PRICES = {
  sharedCpuUsdMonth: 0.69, ramUsdGbMonth: 6.0, volumeUsdGbMonth: 0.15, ipv4UsdMonth: 2.0,
  regionMultiplier: { sin: 1.27 } as Record<string, number>, hoursPerMonth: 720,
};
export const CLOUDFLARE_LINE = { project: 'Dùng chung', item: 'Cloudflare Workers Paid', usdMonth: 5.0 };
/** The Cloudflare line's basis names the partner whose Workers the account runs (var PARTNER_NAME). */
export const cloudflareBasis = (env: Env): string =>
  `Gói thuê bao tháng của tài khoản Cloudflare chạy các Worker ${partnerName(env)}`;
export const FALLBACK_USD_VND = Math.round(25_735 * 1.03);
const SLOT_MS = 8 * 3600_000;
const SLOT_MINUTES = 480;
/** Fly keeps metrics about 11 days; older windows are estimated. */
const METRICS_RETENTION_MS = 10 * 86_400_000;
/** A window is measured a little after it closes, so its last samples have landed. */
const SETTLE_MS = 5 * 60_000;
const MAX_MEASURED_PER_RUN = 90;

export interface CloudLine extends StatementLineIn { org: string; usd: number }

const slotStart = (slot: string): number => Date.parse(`${slot.slice(0, 10)}T${slot.slice(11, 13)}:00:00.000+07:00`);
const monthStart = (month: string): number => Date.parse(`${month}-01T00:00:00.000+07:00`);
const nextMonth = (month: string): string => {
  const [y, m] = month.split('-').map(Number) as [number, number];
  return m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, '0')}`;
};

/** The 8-hour windows of `month` that have closed by `now`, oldest first. */
export function closedSlots(month: string, now: number): string[] {
  const out: string[] = [];
  const end = Math.min(monthStart(nextMonth(month)), now - SETTLE_MS);
  for (let at = monthStart(month); at + SLOT_MS <= end; at += SLOT_MS) out.push(rollupSlot(at));
  return out;
}

const round2 = (n: number): number => Math.round(n * 100) / 100;
const roundMemGb = (bytes: number): number => Math.max(0.25, Math.ceil((bytes / 2 ** 30) * 4) / 4);
const machineMonthlyUsd = (cpus: number, memGb: number, region: string): number =>
  (FLY_PRICES.sharedCpuUsdMonth * cpus + FLY_PRICES.ramUsdGbMonth * memGb) * (FLY_PRICES.regionMultiplier[region] ?? 1);

interface UsageRow {
  slot: string; month: string; fly_org: string; app: string; instance: string; minutes: number;
  cpus: number; mem_gb: number; cpu_kind: string; region: string; source: 'measured' | 'estimate';
}

/** One window of one organisation from Fly's metrics. */
async function measureSlot(api: FlyApi, org: string, slot: string, sizes: Map<string, FlyMachine>): Promise<UsageRow[]> {
  const end = slotStart(slot) + SLOT_MS;
  const [running, memory] = await Promise.all([
    api.query(org, `count_over_time((max by (app, instance, region) (fly_instance_memory_mem_total))[${SLOT_MS / 1000}s:60s])`, end),
    api.query(org, 'max by (app, instance) (max_over_time(fly_instance_memory_mem_total[8h]))', end),
  ]);
  const memBytes = new Map(memory.map((s) => [`${s.metric.app}/${s.metric.instance}`, s.value]));
  return running.filter((s) => s.metric.app && s.metric.instance && s.value > 0).map((s) => {
    const known = sizes.get(s.metric.instance!);
    return {
      slot, month: slot.slice(0, 7), fly_org: org, app: s.metric.app!, instance: s.metric.instance!,
      minutes: Math.min(SLOT_MINUTES, Math.round(s.value)),
      cpus: known?.cpus ?? 1, mem_gb: known?.memGb ?? roundMemGb(memBytes.get(`${s.metric.app}/${s.metric.instance}`) ?? 0),
      cpu_kind: known?.cpuKind ?? 'shared', region: s.metric.region ?? known?.region ?? '', source: 'measured' as const,
    };
  });
}

/** A window older than Fly's metrics: today's started, always-on machines ran it from the app's creation on. */
function estimateSlot(org: string, slot: string, apps: FlyAppInventory[], machines: Map<string, FlyMachine[]>): UsageRow[] {
  const start = slotStart(slot);
  return apps.flatMap((app) => {
    const minutes = Math.min(SLOT_MINUTES, Math.max(0, Math.round((start + SLOT_MS - Math.max(start, Date.parse(app.createdAt))) / 60_000)));
    if (minutes === 0) return [];
    return (machines.get(app.name) ?? []).filter((m) => m.state === 'started' && !m.autostop).map((m) => ({
      slot, month: slot.slice(0, 7), fly_org: org, app: app.name, instance: m.id, minutes,
      cpus: m.cpus, mem_gb: m.memGb, cpu_kind: m.cpuKind, region: m.region, source: 'estimate' as const,
    }));
  });
}

async function saveSlot(env: Env, org: string, slot: string, rows: UsageRow[], at: string): Promise<void> {
  // The marker row (app '') records that the window was done even when nothing ran in it.
  const marker: UsageRow = { slot, month: slot.slice(0, 7), fly_org: org, app: '', instance: org, minutes: 0, cpus: 0, mem_gb: 0, cpu_kind: '', region: '', source: rows[0]?.source ?? 'measured' };
  await env.DB.batch([...rows, marker].map((r) => env.DB.prepare(
    `INSERT OR IGNORE INTO cloud_usage (slot, month, fly_org, app, instance, minutes, cpus, mem_gb, cpu_kind, region, source, measured_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).bind(r.slot, r.month, r.fly_org, r.app, r.instance, r.minutes, r.cpus, r.mem_gb, r.cpu_kind, r.region, r.source, at)));
}

const UNLABELLED = 'Chưa phân loại';

interface Labels { project: string; org: string; charged: boolean | undefined }

/** Who an app's cost belongs to: the statement's own label first, then the hub's app map, then the app name. */
async function labeller(env: Env, statement: StatementIn | null): Promise<(app: string, flyOrg: string) => Labels> {
  const fromStatement = new Map<string, StatementLineIn>();
  for (const line of statement?.cloud?.lines ?? []) {
    const app = line.item.split(' — ')[0]!;
    if (!fromStatement.has(app) || line.charged) fromStatement.set(app, line);
  }
  // A project the statement waives entirely (the development package) is not billed for its servers either.
  const packaged = (statement?.projects ?? []).filter((p) => p.lines.length > 0 && p.lines.every((l) => l.charged === false)).map((p) => p.name);
  const isPackaged = (label: string): boolean => packaged.some((name) => label === name || label.startsWith(`${name} (`));
  const mapped = new Map((await env.DB.prepare(
    'SELECT a.app, p.name, p.org FROM infra_apps a JOIN projects p ON p.id = a.project_id',
  ).all<{ app: string; name: string; org: string }>()).results.map((r) => [r.app, r]));
  const projects = (await env.DB.prepare('SELECT id, name, org FROM projects').all<{ id: string; name: string; org: string }>()).results;
  const byName = new Map(projects.map((p) => [p.name, p]));
  const byId = new Map(projects.map((p) => [p.id, p]));
  // App-name patterns and the Fly organisation whose apps are billed come from var CLOUD_COST_CONFIG (src/deployment.ts).
  const config = cloudCostConfig(env);
  const billed = billedOrg(env);
  return (app, flyOrg) => {
    const line = fromStatement.get(app);
    const project = mapped.get(app) ?? byId.get(config.appProjects.find(([re]) => re.test(app))?.[1] ?? '');
    // The calculator's own "unclassified" is no label: the hub's map or the app name may still place it.
    const stated = line?.project && line.project !== UNLABELLED ? line.project : undefined;
    const label = stated ?? project?.name ?? (app.startsWith('fly-builder') ? 'Dùng chung' : UNLABELLED);
    // Shared or unlabelled servers belong to the hub itself (RT HUB, the owner's own organisation).
    if (!project && (label === 'Dùng chung' || label === UNLABELLED)) return { project: 'RT HUB', org: 'sr', charged: true };
    const org = project?.org ?? byName.get(label)?.org ?? (config.billedFlyOrg !== '' && flyOrg === config.billedFlyOrg && billed !== '' ? billed : 'sr');
    // The calculator's own flag wins; a line it never had is billed unless the project is on the package.
    return { project: label, org, charged: line?.charged ?? !isPackaged(label) };
  };
}

const fraction = (created: string, month: string, now: number): number => {
  const start = monthStart(month);
  const end = monthStart(nextMonth(month));
  const begin = Math.max(Date.parse(created), start);
  const finish = Math.min(now, end);
  return finish <= begin ? 0 : (finish - begin) / (end - start);
};

/** The month's lines from the stored windows and the current inventory. */
export async function cloudLines(
  env: Env, month: string, now: number, inventory: Map<string, FlyAppInventory[]>, statement: StatementIn | null,
): Promise<CloudLine[]> {
  const usd2vnd = statement?.usd_vnd && statement.usd_vnd > 0 ? statement.usd_vnd : FALLBACK_USD_VND;
  const label = await labeller(env, statement);
  const lines: CloudLine[] = [];
  const add = (labels: Labels, item: string, basis: string, usd: number, defaultCharged = false): void => {
    if (usd < 0.005) return;
    lines.push({ project: labels.project, org: labels.org, item, basis, usd: round2(usd), amount_vnd: Math.round(usd * usd2vnd), charged: labels.charged ?? defaultCharged });
  };
  const usage = (await env.DB.prepare(
    `SELECT fly_org, app, cpus, mem_gb, cpu_kind, region,
       SUM(minutes) AS minutes, SUM(CASE WHEN source = 'estimate' THEN minutes ELSE 0 END) AS estimated
     FROM cloud_usage WHERE month = ? AND app <> '' GROUP BY fly_org, app, cpus, mem_gb, cpu_kind, region ORDER BY app`,
  ).bind(month).all<{ fly_org: string; app: string; cpus: number; mem_gb: number; cpu_kind: string; region: string; minutes: number; estimated: number }>()).results;
  const byApp = new Map<string, typeof usage>();
  for (const row of usage) byApp.set(`${row.fly_org}/${row.app}`, [...(byApp.get(`${row.fly_org}/${row.app}`) ?? []), row]);
  for (const rows of byApp.values()) {
    const { fly_org, app } = rows[0]!;
    const usd = rows.reduce((t, r) => t + (machineMonthlyUsd(r.cpus, r.mem_gb, r.region) * r.minutes) / (FLY_PRICES.hoursPerMonth * 60), 0);
    const hours = rows.reduce((t, r) => t + r.minutes, 0) / 60;
    const estimated = rows.reduce((t, r) => t + r.estimated, 0) / 60;
    const sizes = rows.map((r) => `${r.cpu_kind}-cpu-${r.cpus}x, ${r.mem_gb} GB RAM${r.region ? `, ${r.region}` : ''} (${machineMonthlyUsd(r.cpus, r.mem_gb, r.region).toFixed(2)} USD/tháng)`);
    const note = estimated > 0 ? `, trong đó ${estimated.toFixed(1)} giờ ước tính cho thời gian Fly không còn lưu số liệu` : '';
    add(label(app, fly_org), `${app} — Máy chủ ứng dụng`,
      `${[...new Set(sizes)].join('; ')}; thực tế chạy ${hours.toFixed(1)} giờ máy${note}; tính theo giờ ÷ ${FLY_PRICES.hoursPerMonth} giờ/tháng`, usd);
  }
  for (const [flyOrg, apps] of inventory) {
    for (const app of apps) {
      for (const volume of app.volumes) {
        const monthly = FLY_PRICES.volumeUsdGbMonth * volume.sizeGb;
        const share = fraction(volume.createdAt, month, now);
        add(label(app.name, flyOrg), `${app.name} — Lưu trữ dữ liệu`, `${volume.sizeGb} GB; ${monthly.toFixed(2)} USD/tháng × ${Math.round(share * 100)}% tháng`, monthly * share);
      }
      for (const ip of app.ipv4) {
        const share = fraction(ip.createdAt, month, now);
        add(label(app.name, flyOrg), `${app.name} — Địa chỉ IP cố định`, `${FLY_PRICES.ipv4UsdMonth.toFixed(2)} USD/tháng × ${Math.round(share * 100)}% tháng`, FLY_PRICES.ipv4UsdMonth * share);
      }
    }
  }
  const cfShare = fraction(`${month}-01T00:00:00.000+07:00`, month, now);
  const cfCharged = statement?.cloud?.lines.find((l) => l.item === CLOUDFLARE_LINE.item)?.charged;
  add({ project: CLOUDFLARE_LINE.project, org: billedOrg(env), charged: cfCharged }, CLOUDFLARE_LINE.item,
    `${cloudflareBasis(env)}; ${CLOUDFLARE_LINE.usdMonth.toFixed(2)} USD/tháng × ${Math.round(cfShare * 100)}% tháng`, CLOUDFLARE_LINE.usdMonth * cfShare, true);
  // R2 storage needs Cloudflare analytics the hub has no key for: carry the calculator's line as it stands.
  for (const line of statement?.cloud?.lines.filter((l) => l.item.startsWith('Cloudflare R2')) ?? []) {
    lines.push({ ...line, org: billedOrg(env), usd: line.usd ?? 0 });
  }
  return lines;
}

/** The month's statement, or the latest earlier one, for its labels, billing flags and exchange rate. */
async function statementFor(env: Env, month: string): Promise<StatementIn | null> {
  const row = await env.DB.prepare('SELECT payload FROM cost_statements WHERE month <= ? ORDER BY month DESC LIMIT 1').bind(month).first<{ payload: string }>();
  return row ? (JSON.parse(row.payload) as StatementIn) : null;
}

export interface CloudCostRun { ran: boolean; slot?: string; measured?: number; estimated?: number; months?: Array<{ month: string; total_usd: number; lines: number }> }

/** Cron: once per 8-hour window. Measures the closed windows not yet stored, then recomputes the month's lines. */
export async function runCloudCost(env: Env, now: number, api: FlyApi | null = flyApi(env)): Promise<CloudCostRun> {
  if (!api) return { ran: false };
  const slot = rollupSlot(now);
  const previous = await getSetting(env, 'cloud_cost_slot');
  const at = new Date(now).toISOString();
  if (!(await setSetting(env, 'cloud_cost_slot', slot, at))) return { ran: false, slot };
  try {
    // The month just ended still gets its last window measured on the first run of the new month.
    const months = [...new Set([rollupSlot(now - SLOT_MS).slice(0, 7), slot.slice(0, 7)])];
    const inventory = new Map<string, FlyAppInventory[]>();
    const machines = new Map<string, FlyMachine[]>();
    for (const org of api.orgs) {
      const apps = await api.inventory(org);
      inventory.set(org, apps);
      for (const app of apps) machines.set(app.name, await api.machines(org, app.name));
    }
    const sizes = new Map([...machines.values()].flat().map((m) => [m.id, m]));
    let measured = 0;
    let estimated = 0;
    for (const month of months) {
      const done = new Set((await env.DB.prepare(`SELECT slot || '/' || instance AS k FROM cloud_usage WHERE month = ? AND app = ''`)
        .bind(month).all<{ k: string }>()).results.map((r) => r.k));
      for (const org of api.orgs) {
        for (const s of closedSlots(month, now).filter((x) => !done.has(`${x}/${org}`))) {
          if (slotStart(s) + SLOT_MS >= now - METRICS_RETENTION_MS) {
            if (measured >= MAX_MEASURED_PER_RUN) continue; // the rest waits for the next window
            await saveSlot(env, org, s, await measureSlot(api, org, s, sizes), at);
            measured += 1;
          } else {
            await saveSlot(env, org, s, estimateSlot(org, s, inventory.get(org) ?? [], machines), at);
            estimated += 1;
          }
        }
      }
    }
    const results: NonNullable<CloudCostRun['months']> = [];
    for (const month of months) {
      const lines = await cloudLines(env, month, now, inventory, await statementFor(env, month));
      const totalUsd = round2(lines.reduce((t, l) => t + l.usd, 0));
      const totalVnd = lines.reduce((t, l) => t + l.amount_vnd, 0);
      await env.DB.prepare(
        `INSERT INTO cloud_costs (month, lines, total_usd, total_vnd, measured_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (month) DO UPDATE SET lines = excluded.lines, total_usd = excluded.total_usd,
           total_vnd = excluded.total_vnd, measured_at = excluded.measured_at`,
      ).bind(month, JSON.stringify(lines), totalUsd, totalVnd, at).run();
      results.push({ month, total_usd: totalUsd, lines: lines.length });
    }
    return { ran: true, slot, measured, estimated, months: results };
  } catch (error) {
    await setSetting(env, 'cloud_cost_slot', previous, at); // let the next run try this window again
    throw error;
  }
}

/** What the cost page shows for a month's cloud: the hub's own measurement when it has one. */
export async function hubCloud(env: Env, month: string): Promise<{ lines: CloudLine[]; measured_at: string } | null> {
  const row = await env.DB.prepare('SELECT lines, measured_at FROM cloud_costs WHERE month = ?').bind(month).first<{ lines: string; measured_at: string }>();
  return row ? { lines: JSON.parse(row.lines) as CloudLine[], measured_at: row.measured_at } : null;
}
