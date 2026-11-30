import type { Env } from '../env';

/**
 * Read-only access to Fly.io for the hub's own cloud cost measurement (RT-0425): the organisation's apps with their
 * volumes and dedicated IPs (GraphQL), each app's machines with their sizes (Machines API), and instant Prometheus
 * queries for running minutes. Every call uses the organisation's read-only token from FLY_METRICS_TOKENS.
 */

export interface FlyAppInventory {
  name: string;
  createdAt: string;
  volumes: Array<{ sizeGb: number; createdAt: string }>;
  ipv4: Array<{ createdAt: string }>;
}

export interface FlyMachine {
  id: string;
  state: string;
  region: string;
  cpus: number;
  memGb: number;
  cpuKind: string;
  autostop: boolean;
}

export interface PromSample { metric: Record<string, string>; value: number }

export interface FlyApi {
  orgs: string[];
  inventory(org: string): Promise<FlyAppInventory[]>;
  machines(org: string, app: string): Promise<FlyMachine[]>;
  query(org: string, promql: string, time: number): Promise<PromSample[]>;
}

const INVENTORY = `query($slug: String!) { organization(slug: $slug) { apps(first: 200) { nodes {
  name createdAt volumes { nodes { sizeGb createdAt } } ipAddresses { nodes { type createdAt } } } } } }`;

type RawMachine = {
  id: string; state: string; region: string;
  config?: { guest?: { cpus?: number; memory_mb?: number; cpu_kind?: string }; services?: Array<{ autostop?: unknown }> };
};

/** Null when FLY_METRICS_TOKENS is not configured: the measurement is off, like the other optional integrations. */
export function flyApi(env: Env, fetcher: typeof fetch = fetch): FlyApi | null {
  if (!env.FLY_METRICS_TOKENS) return null;
  const tokens = JSON.parse(env.FLY_METRICS_TOKENS) as Record<string, string>;
  const auth = (org: string): string => {
    const token = tokens[org];
    if (!token) throw new Error(`no Fly token for organisation ${org}`);
    return token.includes(' ') ? token : `FlyV1 ${token}`;
  };
  const call = async <T>(org: string, url: string, body?: unknown): Promise<T> => {
    const response = await fetcher(url, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { Authorization: auth(org), 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!response.ok) throw new Error(`Fly ${new URL(url).host} for ${org}: HTTP ${response.status}`);
    return (await response.json()) as T;
  };
  return {
    orgs: Object.keys(tokens),
    async inventory(org) {
      const answer = await call<{ errors?: unknown[]; data?: { organization?: { apps: { nodes: Array<{
        name: string; createdAt: string; volumes: { nodes: Array<{ sizeGb: number; createdAt: string }> };
        ipAddresses: { nodes: Array<{ type: string; createdAt: string }> };
      }> } } } }>(org, 'https://api.fly.io/graphql', { query: INVENTORY, variables: { slug: org } });
      if (answer.errors?.length || !answer.data?.organization) throw new Error(`Fly GraphQL for ${org}: ${JSON.stringify(answer.errors ?? 'no organisation').slice(0, 200)}`);
      return answer.data.organization.apps.nodes.map((a) => ({
        name: a.name, createdAt: a.createdAt, volumes: a.volumes.nodes,
        ipv4: a.ipAddresses.nodes.filter((ip) => ip.type === 'v4'),
      }));
    },
    async machines(org, app) {
      const list = await call<RawMachine[]>(org, `https://api.machines.dev/v1/apps/${encodeURIComponent(app)}/machines`);
      return list.filter((m) => m.state !== 'destroyed').map((m) => ({
        id: m.id, state: m.state, region: m.region,
        cpus: m.config?.guest?.cpus ?? 1,
        memGb: (m.config?.guest?.memory_mb ?? 256) / 1024,
        cpuKind: m.config?.guest?.cpu_kind ?? 'shared',
        autostop: (m.config?.services ?? []).some((s) => s.autostop !== undefined && s.autostop !== null && s.autostop !== false && s.autostop !== 'off'),
      }));
    },
    async query(org, promql, time) {
      const url = `https://api.fly.io/prometheus/${encodeURIComponent(org)}/api/v1/query?query=${encodeURIComponent(promql)}&time=${Math.floor(time / 1000)}`;
      const body = await call<{ status?: string; error?: string; data?: { result?: Array<{ metric: Record<string, string>; value: [number, string] }> } }>(org, url);
      if (body.status !== 'success') throw new Error(`Fly metrics ${org}: ${body.error ?? 'query failed'}`);
      return (body.data?.result ?? []).map((r) => ({ metric: r.metric, value: Number(r.value[1]) }));
    },
  };
}
