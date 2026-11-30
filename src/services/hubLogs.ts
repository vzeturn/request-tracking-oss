import { publicHost } from '../deployment';
import type { Env } from '../env';
import { getSetting, setSetting } from './settings';
import type { AlertOutcome } from './alertHooks';

/**
 * Read-only logs for the hub's AI assistants (RT-0795, for RT-0773): which Worker version is live and since when
 * (`deploy_log`), and what the signal sweep did lately plus the mutes it applied (`signal_sweep_log`).
 * Nothing here holds a secret; both are kept as small settings rows, newest first.
 */

/** Worker version metadata binding (RT-0795); kept out of Env so the golden-set fingerprints stay put. Unset in tests. */
interface VersionMeta { id: string; tag?: string; timestamp?: string }
const versionOf = (env: Env): VersionMeta | undefined => (env as unknown as { CF_VERSION_METADATA?: VersionMeta }).CF_VERSION_METADATA;

const DEPLOY_KEY = 'deploy_log';
const SWEEP_KEY = 'signal_sweep_log';
export const MAX_DEPLOYS = 20;
export const MAX_SWEEPS = 24;

export interface DeployEntry { version_id: string; tag: string; uploaded_at: string; first_seen_at: string }
export interface SweepEntry {
  at: string; read: string[]; unreachable: string[]; judged: boolean;
  /** Why a project was unreachable (already redacted, RT-1136), and what the Fly log leg did in the same slot. */
  errors?: Record<string, string>; log_apps?: string[]; log_skipped?: string[];
  filed: { request: string | null; created: boolean; note: string }[];
}

function parse<T>(raw: string): T[] {
  try { const v = raw ? (JSON.parse(raw) as unknown) : []; return Array.isArray(v) ? (v as T[]) : []; } catch { return []; }
}

/** Notes the running Worker version the first time it is seen; returns the history, newest first. Never throws. */
export async function recordDeploy(env: Env, now: number): Promise<DeployEntry[]> {
  const history = parse<DeployEntry>(await getSetting(env, DEPLOY_KEY));
  const meta = versionOf(env);
  if (!meta?.id || history[0]?.version_id === meta.id) return history;
  const next = [{ version_id: meta.id, tag: meta.tag ?? '', uploaded_at: meta.timestamp ?? '', first_seen_at: new Date(now).toISOString() }, ...history].slice(0, MAX_DEPLOYS);
  await setSetting(env, DEPLOY_KEY, JSON.stringify(next), new Date(now).toISOString())
    .catch((error: unknown) => console.error(JSON.stringify({ event: 'deploy_log_failed', error: String(error) })));
  return next;
}

export async function deployLog(env: Env, now = Date.now()) {
  const history = await recordDeploy(env, now);
  const meta = versionOf(env);
  return {
    worker: 'request-tracking',
    host: publicHost(env),
    current: meta?.id ? { version_id: meta.id, tag: meta.tag ?? '', uploaded_at: meta.timestamp ?? '' } : null,
    note: meta?.id ? 'uploaded_at = when this Worker version was uploaded (deploy time); first_seen_at = when the hub first ran it.' : 'Version metadata is not bound in this environment.',
    history,
  };
}

/** Appended by the sweep after each slot; a failing write only loses the entry. */
export async function recordSweep(env: Env, now: number, report: { read: string[]; unreachable: string[]; errors?: Record<string, string>; judged: boolean; filed: AlertOutcome[]; logs?: { apps: string[]; skipped: string[] } }): Promise<void> {
  try {
    const entry: SweepEntry = {
      at: new Date(now).toISOString(), read: report.read, unreachable: report.unreachable, judged: report.judged,
      ...(report.errors ? { errors: report.errors } : {}),
      ...(report.logs ? { log_apps: report.logs.apps, log_skipped: report.logs.skipped } : {}),
      filed: report.filed.map((f) => ({ request: f.request, created: f.created, note: f.note.slice(0, 200) })),
    };
    const next = [entry, ...parse<SweepEntry>(await getSetting(env, SWEEP_KEY))].slice(0, MAX_SWEEPS);
    await setSetting(env, SWEEP_KEY, JSON.stringify(next), entry.at);
  } catch (error) {
    console.error(JSON.stringify({ event: 'sweep_log_failed', error: String(error) }));
  }
}

export async function signalSweepLog(env: Env, args: { project_id?: string; limit?: number }, now = Date.now()) {
  const limit = Math.min(Math.max(Math.trunc(Number(args.limit ?? 10)) || 10, 1), MAX_SWEEPS);
  const project = typeof args.project_id === 'string' ? args.project_id : '';
  const sweeps = parse<SweepEntry>(await getSetting(env, SWEEP_KEY)).slice(0, limit)
    .map((s) => (project ? { ...s, read: s.read.filter((p) => p === project), unreachable: s.unreachable.filter((p) => p === project), errors: Object.fromEntries(Object.entries(s.errors ?? {}).filter(([p]) => p === project)) } : s));
  const at = new Date(now).toISOString();
  const { results } = await env.DB.prepare(
    `SELECT id, project_id, tenant, signal, reason, created_at, expires_at, ended_at, hits, last_hit_at FROM signal_mutes
     WHERE (? = '' OR project_id = ?) ORDER BY id DESC LIMIT 30`,
  ).bind(project, project).all<{ id: number; expires_at: string; ended_at: string } & Record<string, unknown>>();
  const mutes = results.map((m) => ({ ...m, state: m.ended_at ? 'ended' : m.expires_at > at ? 'active' : 'expired' }));
  return { sweeps, mutes, note: 'sweeps newest first (a sweep runs every 30 minutes); mutes.hits counts alerts swallowed by that mute, last_hit_at the latest.' };
}
