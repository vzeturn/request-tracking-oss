import { forbidden, invalid, type Env } from '../env';
import type { Ctx } from './context';
import { getSetting } from './settings';

// Declared here, not in src/env.ts: env.ts is a golden-set guarded file (see observability/sentry.ts for the same reason).
declare module '../env' {
  interface Env {
    /** Sentry base URL; default https://de.sentry.io (the hub's org is in the German region). */
    SENTRY_URL?: string;
    /** Sentry organisation slug whose projects the post-release check reads. */
    SENTRY_ORG?: string;
    /** Sentry auth token with project:read and event:read (Worker secret, never logged). */
    SENTRY_AUTH_TOKEN?: string;
  }
}

/**
 * Signals of the post-release watch (RT-1050 F, ADR 0138): synthetic probes the hub fetches and the Sentry RUM query.
 * Both take an injectable fetch so tests never touch the network; neither throws for a failed remote call, the failure
 * is returned as data (a probe that fails is the signal, a Sentry outage is "no signal").
 */

export type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

export interface ProbeRow { id: number; project_id: string; url: string; expect_status: number; interval_minutes: number; active: number }
export interface ProbeResult { url: string; ok: boolean; status: number | null; expected: number; error?: string }
export interface SentryIssue { id: string; short_id: string; title: string; events: number; link: string; first_seen: string }
export type SentryReading =
  | { status: 'unconfigured' }
  | { status: 'error'; error: string }
  | { status: 'ok'; issues: SentryIssue[]; events: number };

export const MAX_ACTIVE_PROBES = 10;
export const PROBE_ATTEMPTS = 2;
const PROBE_TIMEOUT_MS = 8_000;
const SENTRY_TIMEOUT_MS = 10_000;
const DEFAULT_SENTRY_URL = 'https://de.sentry.io';
const SLUG = /^[a-z0-9][a-z0-9_-]{0,59}$/;

// ---------- probe validation ----------

const PRIVATE_HOST = /^(localhost|.*\.localhost|.*\.local|.*\.internal|.*\.lan|.*\.home\.arpa)$/i;

/** A probe URL is public https: no credentials, no secret-looking query, no IP literal, no local or internal host name. */
export function checkProbeUrl(raw: unknown): string {
  const text = typeof raw === 'string' ? raw.trim() : '';
  if (text === '' || text.length > 300 || /\s/.test(text)) throw invalid('url must be 1-300 characters without spaces.');
  let url: URL;
  try {
    url = new URL(text);
  } catch (error) {
    throw invalid(`url must be an absolute https URL (${error instanceof Error ? error.message : 'unparsable'}).`);
  }
  if (url.protocol !== 'https:') throw invalid('url must be an https URL.');
  if (url.username || url.password || /(token|key|secret|password|sig|auth)=/i.test(url.search)) {
    throw invalid('url must not embed credentials; a probe is an unauthenticated GET.');
  }
  const host = url.hostname.replace(/\.$/, '');
  if (host.includes(':') || /^\d{1,3}(\.\d{1,3}){3}$/.test(host) || /^\d+$/.test(host) || /^0x/i.test(host)) {
    throw invalid('url must use a host name, not an IP address.');
  }
  if (!host.includes('.') || PRIVATE_HOST.test(host)) throw invalid('url must be a public host name.');
  url.hash = '';
  return url.toString();
}

function intIn(value: unknown, fallback: number, min: number, max: number, field: string): number {
  if (value === undefined || value === null || value === '') return fallback;
  const n = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  if (typeof n !== 'number' || !Number.isInteger(n) || n < min || n > max) throw invalid(`${field} must be an integer ${min}-${max}.`);
  return n;
}

/** Create, replace or switch off the synthetic probe (project, url). Owner or agent only. */
export async function setSyntheticProbe(ctx: Ctx, input: Record<string, unknown>): Promise<{ probe: ProbeRow; created: boolean }> {
  if (ctx.actor.kind !== 'owner' && ctx.actor.kind !== 'agent') throw forbidden();
  const projectId = typeof input.project === 'string' ? input.project.trim() : '';
  if (projectId === '') throw invalid('project is required.');
  if (!(await ctx.env.DB.prepare('SELECT id FROM projects WHERE id = ?').bind(projectId).first())) throw invalid(`Unknown project: ${projectId}.`);
  const url = checkProbeUrl(input.url);
  const expect = intIn(input.expect_status, 200, 100, 599, 'expect_status');
  const interval = intIn(input.interval_minutes, 5, 1, 60, 'interval_minutes');
  if (input.active !== undefined && typeof input.active !== 'boolean') throw invalid('active must be true or false.');
  const active = input.active === false ? 0 : 1;
  const db = ctx.env.DB;
  const existing = await db.prepare('SELECT id, active FROM synthetic_probes WHERE project_id = ? AND url = ?').bind(projectId, url).first<{ id: number; active: number }>();
  if (active === 1 && existing?.active !== 1) {
    const n = await db.prepare('SELECT COUNT(*) AS n FROM synthetic_probes WHERE project_id = ? AND active = 1').bind(projectId).first<{ n: number }>();
    if ((n?.n ?? 0) >= MAX_ACTIVE_PROBES) throw invalid(`A project may have at most ${MAX_ACTIVE_PROBES} active probes.`);
  }
  const now = new Date().toISOString();
  const written = await db.prepare(
    'INSERT INTO synthetic_probes (project_id, url, expect_status, interval_minutes, active, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?) ' +
    'ON CONFLICT (project_id, url) DO UPDATE SET expect_status = excluded.expect_status, interval_minutes = excluded.interval_minutes, ' +
    'active = excluded.active, updated_at = excluded.updated_at',
  ).bind(projectId, url, expect, interval, active, now, now).run();
  if ((written.meta.changes ?? 0) !== 1) throw new Error(`Synthetic probe write changed ${written.meta.changes ?? 0} rows, expected 1.`);
  const probe = await db.prepare('SELECT id, project_id, url, expect_status, interval_minutes, active FROM synthetic_probes WHERE project_id = ? AND url = ?')
    .bind(projectId, url).first<ProbeRow>();
  if (!probe) throw new Error('Synthetic probe vanished after its write.');
  return { probe, created: existing === null };
}

export async function activeProbes(env: Env, projectId: string): Promise<ProbeRow[]> {
  const { results } = await env.DB.prepare(
    'SELECT id, project_id, url, expect_status, interval_minutes, active FROM synthetic_probes WHERE project_id = ? AND active = 1 ORDER BY id',
  ).bind(projectId).all<ProbeRow>();
  return results;
}

/** How often a watch of the project is checked: the shortest probe interval, else 5 minutes. */
export const checkEveryMinutes = (probes: ProbeRow[]): number => probes.reduce((m, p) => Math.min(m, p.interval_minutes), 5);

// ---------- running probes ----------

async function probeOnce(fetcher: Fetch, probe: ProbeRow): Promise<ProbeResult> {
  let last: ProbeResult = { url: probe.url, ok: false, status: null, expected: probe.expect_status, error: 'not run' };
  for (let attempt = 0; attempt < PROBE_ATTEMPTS; attempt += 1) {
    try {
      // redirect: manual, so a 3xx is judged as itself and a probe can never be walked to another host.
      const res = await fetcher(probe.url, { method: 'GET', redirect: 'manual', signal: AbortSignal.timeout(PROBE_TIMEOUT_MS), headers: { 'user-agent': 'rt-hub-synthetic/1' } });
      await res.body?.cancel();
      last = { url: probe.url, ok: res.status === probe.expect_status, status: res.status, expected: probe.expect_status };
    } catch (error) {
      last = { url: probe.url, ok: false, status: null, expected: probe.expect_status, error: error instanceof Error ? error.name : 'fetch failed' };
    }
    if (last.ok) return last;
  }
  return last;
}

/** Every probe of the project, each tried up to PROBE_ATTEMPTS times: it fails only when all attempts fail. */
export const runProbes = (fetcher: Fetch, probes: ProbeRow[]): Promise<ProbeResult[]> => Promise.all(probes.map((p) => probeOnce(fetcher, p)));

// ---------- Sentry RUM ----------

/** Sentry project slug of a hub project: the setting post_release_sentry_project.<id>, else the project id itself. */
export async function sentryProjectOf(env: Env, projectId: string): Promise<string> {
  const slug = (await getSetting(env, `post_release_sentry_project.${projectId}`)).trim();
  return SLUG.test(slug) ? slug : projectId;
}

function sentryBase(env: Env): string | null {
  const base = (env.SENTRY_URL?.trim() || DEFAULT_SENTRY_URL).replace(/\/+$/, '');
  return /^https:\/\/[a-z0-9.-]+(:\d+)?$/i.test(base) ? base : null;
}

async function sentryGet(fetcher: Fetch, env: Env, path: string): Promise<unknown> {
  const base = sentryBase(env);
  if (!base) throw new Error('SENTRY_URL is not a plain https origin.');
  const res = await fetcher(`${base}${path}`, {
    method: 'GET', redirect: 'manual', signal: AbortSignal.timeout(SENTRY_TIMEOUT_MS),
    headers: { authorization: `Bearer ${env.SENTRY_AUTH_TOKEN ?? ''}`, accept: 'application/json' },
  });
  if (!res.ok) {
    await res.body?.cancel();
    throw new Error(`Sentry answered ${res.status}.`);
  }
  return res.json();
}

const asCount = (value: unknown): number => {
  const n = typeof value === 'string' ? Number(value) : value;
  return typeof n === 'number' && Number.isFinite(n) && n >= 0 ? n : 0;
};
const str = (value: unknown, max: number): string => (typeof value === 'string' ? value.slice(0, max) : '');

/** Parses the issues answer; entries without an id are dropped, counts arrive as strings. Exported for table tests. */
export function parseIssues(body: unknown): SentryIssue[] {
  if (!Array.isArray(body)) throw new Error('Sentry issues answer is not a list.');
  return body.flatMap((raw): SentryIssue[] => {
    if (!raw || typeof raw !== 'object') return [];
    const row = raw as Record<string, unknown>;
    const id = str(row.id, 40);
    if (id === '') return [];
    return [{ id, short_id: str(row.shortId, 60), title: str(row.title, 200), events: asCount(row.count), link: str(row.permalink, 300), first_seen: str(row.firstSeen, 40) }];
  });
}

/** Sums a project stats answer ([[unix, count], ...]). Exported for table tests. */
export function sumStats(body: unknown): number {
  if (!Array.isArray(body)) throw new Error('Sentry stats answer is not a list.');
  return body.reduce<number>((sum, point) => (Array.isArray(point) ? sum + asCount(point[1]) : sum), 0);
}

const unix = (ms: number): number => Math.floor(ms / 1000);

const configured = (env: Env): boolean => Boolean(env.SENTRY_AUTH_TOKEN && env.SENTRY_ORG);

/** Events per hour of the project in the 24 h before `beforeMs`; null when Sentry is not configured or failed. */
export async function sentryBaseline(env: Env, projectId: string, beforeMs: number, fetcher: Fetch): Promise<number | null> {
  if (!configured(env)) return null;
  try {
    const slug = await sentryProjectOf(env, projectId);
    const since = beforeMs - 24 * 3_600_000;
    const stats = await sentryGet(fetcher, env, `/api/0/projects/${encodeURIComponent(env.SENTRY_ORG ?? '')}/${encodeURIComponent(slug)}/stats/?stat=received&resolution=1h&since=${unix(since)}&until=${unix(beforeMs)}`);
    return sumStats(stats) / 24;
  } catch (error) {
    console.warn(JSON.stringify({ event: 'post_release_baseline_failed', project: projectId, error: error instanceof Error ? error.message : String(error) }));
    return null;
  }
}

/** New issues (first seen since the release) and the event count since the release. A Sentry failure is data, not a throw. */
export async function readSentry(env: Env, projectId: string, sinceMs: number, nowMs: number, fetcher: Fetch): Promise<SentryReading> {
  if (!configured(env)) return { status: 'unconfigured' };
  try {
    const org = encodeURIComponent(env.SENTRY_ORG ?? '');
    const slug = encodeURIComponent(await sentryProjectOf(env, projectId));
    const sinceIso = new Date(sinceMs).toISOString().slice(0, 19);
    const issues = parseIssues(await sentryGet(fetcher, env, `/api/0/projects/${org}/${slug}/issues/?query=${encodeURIComponent(`firstSeen:>${sinceIso}`)}&sort=date&limit=25`));
    // 10 s buckets exist only for short spans; beyond an hour the 1 h buckets overcount by at most one bucket edge.
    const resolution = nowMs - sinceMs <= 3_600_000 ? '10s' : '1h';
    const events = sumStats(await sentryGet(fetcher, env, `/api/0/projects/${org}/${slug}/stats/?stat=received&resolution=${resolution}&since=${unix(sinceMs)}&until=${unix(nowMs)}`));
    return { status: 'ok', issues, events };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.warn(JSON.stringify({ event: 'post_release_sentry_failed', project: projectId, error: message.slice(0, 200) }));
    return { status: 'error', error: message.slice(0, 200) };
  }
}
