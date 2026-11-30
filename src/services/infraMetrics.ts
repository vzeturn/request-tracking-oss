import type { Env } from '../env';

/**
 * What the daily infrastructure review reads about each Fly app (ADR 0026), from Fly's hosted Prometheus.
 * Every figure is the worst instance of the app over the window, so one sick machine is never averaged away.
 */
export interface AppMetrics {
  app: string;
  /** Highest share of memory in use over 24 hours, 0..1 (the kernel's "available" counts reclaimable cache as free). */
  memPeak?: number;
  memMb?: number;
  oom24h?: number;
  oom7d?: number;
  /** Share of time every task stalled waiting for memory over 24 hours, in percent. */
  pressurePct?: number;
  /** Fullest filesystem of the app over 24 hours, 0..1. */
  diskPeak?: number;
  /** Free space trend over 7 days reaches zero within 14 days. */
  diskFullSoon?: boolean;
  loadP95?: number;
  cpus?: number;
}

export interface Sample { app: string; value: number }
/** One instant query against one Fly organisation's metrics. */
export type MetricsSource = (org: string, query: string) => Promise<Sample[]>;

export class MetricsAuthError extends Error {}

/** Size, disk and CPU count read the last 24 h, not the instant: a machine that scales to zero has no instant sample. */
const QUERIES: Array<[keyof Omit<AppMetrics, 'app' | 'diskFullSoon'> | 'diskSoon', string]> = [
  ['memPeak', 'max by (app) (max_over_time((1 - fly_instance_memory_mem_available / fly_instance_memory_mem_total)[24h:5m]))'],
  ['memMb', 'max by (app) (max_over_time(fly_instance_memory_mem_total[24h])) / 1048576'],
  ['oom24h', 'sum by (app) (increase(fly_instance_exit_oom[24h]))'],
  ['oom7d', 'sum by (app) (increase(fly_instance_exit_oom[7d]))'],
  ['pressurePct', 'max by (app) (rate(fly_instance_memory_pressure_full[24h])) / 10000'],
  ['diskPeak', 'max by (app) (max_over_time((1 - fly_instance_filesystem_blocks_avail / fly_instance_filesystem_blocks)[24h:5m]))'],
  ['diskSoon', 'min by (app) (predict_linear(fly_instance_filesystem_blocks_avail[7d], 14 * 86400))'],
  ['loadP95', 'max by (app) (quantile_over_time(0.95, fly_instance_load_average{minutes="5"}[24h]))'],
  ['cpus', 'max by (app) (count by (app, instance) (max_over_time(fly_instance_cpu{mode="idle"}[24h])))'],
];

/** Figures for every app of the given organisations; an app missing a figure (no data yet) simply lacks it. */
export async function collect(source: MetricsSource, orgs: string[]): Promise<Map<string, AppMetrics>> {
  const byApp = new Map<string, AppMetrics>();
  const runs = orgs.flatMap((org) => QUERIES.map(async ([key, query]) => ({ key, samples: await source(org, query) })));
  for (const { key, samples } of await Promise.all(runs)) {
    for (const { app, value } of samples) {
      if (!Number.isFinite(value)) continue;
      const m = byApp.get(app) ?? { app };
      if (key === 'diskSoon') m.diskFullSoon = value < 0;
      else m[key] = value;
      byApp.set(app, m);
    }
  }
  return byApp;
}

/** FLY_METRICS_TOKENS: JSON object of Fly organisation slug to a read-only token. Null when not configured. */
export function flyPrometheus(env: Env, fetcher: typeof fetch = fetch): MetricsSource | null {
  if (!env.FLY_METRICS_TOKENS) return null; // not configured: the review is off, like the other optional integrations
  const tokens = JSON.parse(env.FLY_METRICS_TOKENS) as Record<string, string>; // malformed: fail loudly in the cron log
  return async (org, query) => {
    const token = tokens[org];
    if (!token) throw new MetricsAuthError(`no metrics token for Fly organisation ${org}`);
    const url = `https://api.fly.io/prometheus/${encodeURIComponent(org)}/api/v1/query?query=${encodeURIComponent(query)}`;
    const response = await fetcher(url, { headers: { Authorization: token.includes(' ') ? token : `FlyV1 ${token}` } });
    if (response.status === 401 || response.status === 403) throw new MetricsAuthError(`Fly metrics refused the token for ${org} (${response.status})`);
    if (!response.ok) throw new Error(`Fly metrics ${org}: HTTP ${response.status}`);
    const body = (await response.json()) as { status?: string; error?: string; data?: { result?: Array<{ metric: { app?: string }; value: [number, string] }> } };
    if (body.status !== 'success') throw new Error(`Fly metrics ${org}: ${body.error ?? 'query failed'}`);
    return (body.data?.result ?? []).flatMap((r) => (r.metric.app ? [{ app: r.metric.app, value: Number(r.value[1]) }] : []));
  };
}
