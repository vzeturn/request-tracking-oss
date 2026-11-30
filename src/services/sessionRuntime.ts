import type { Env } from '../env';
import type { FireTarget } from './accountLanes';
import { fireText } from './firePrompt';
import { getSetting, setSetting } from './settings';
import { cloudOffLine, cloudOffState } from './cloudOff';

/**
 * The runtime that runs AI work sessions is a port (RT-0508, ADR 0077), so the hub does not stand or fall with one
 * vendor API. The primary runtime is the Claude Code routine (a beta API): the hub wakes a session and it pulls its
 * request from /mcp/dispatch. The fallback is a session on a watcher machine: machines pull work themselves, so while
 * it is active the hub wakes nothing and lets machines claim what the cloud would otherwise keep (cloudFirst). A paid
 * runtime (Claude Managed Agents) would be one more push adapter; it is not built because it costs new money.
 *
 * Health: a wake the routine refuses (anything but a usage limit, which accountLanes cools down) or a woken session
 * that never calls in counts as a failure; FAIL_LIMIT in a row switch to the fallback. While down the hub still probes
 * the routine once per PROBE_GAP_MS and switches back as soon as a session woken by a probe takes a cloud pass.
 */

export type RuntimeName = 'routine' | 'machine';

/**
 * An account's usage as a routine fire answer reports it (RT-0603), when the answer carries Anthropic's unified
 * rate-limit headers: percentages 0-100 and reset times. Only these numbers leave the response; never a credential.
 */
export interface RoutineLimits {
  five_hour: { used_percentage: number; resets_at: string | null } | null;
  seven_day: { used_percentage: number; resets_at: string | null } | null;
}
/** `limits` is set when the answer carried usage headers; `limitHeaders` names the rate-limit headers it carried. */
export type WakeOutcome = ({ ok: true } | { ok: false; status: number; detail: string; retryAfter: string | null })
  & { limits?: RoutineLimits; limitHeaders?: string[] };

const LIMIT_HEADER = /^(anthropic-ratelimit|x-ratelimit|ratelimit)/i;
const UNIFIED = 'anthropic-ratelimit-unified-';

/** A utilization header: Anthropic sends a fraction (1.0 = the whole window), as a percentage 0-100; else null. */
function pctOf(raw: string | null): number | null {
  if (raw === null || raw.trim() === '') return null;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) return null;
  return Math.min(100, Math.round(value * 1000) / 10);
}

/** Resets lie within a week of now; anything outside that is not a reset time (a wrong unit, a bad value). */
const RESET_HORIZON_MS = 8 * 86400_000;

/** A reset header: unix seconds or an HTTP/ISO date, as an ISO timestamp within RESET_HORIZON_MS; else null. */
function resetOf(raw: string | null): string | null {
  if (raw === null || raw.trim() === '') return null;
  const seconds = Number(raw);
  const ms = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(raw);
  if (!Number.isFinite(ms) || Math.abs(ms - Date.now()) > RESET_HORIZON_MS) return null;
  return new Date(ms).toISOString();
}

/** The usage an answer reports (null without a 5-hour or weekly utilization header) and the rate-limit header names. */
export function readLimitHeaders(headers: Headers): { limits: RoutineLimits | null; names: string[] } {
  const names: string[] = [];
  headers.forEach((_value, name) => { if (LIMIT_HEADER.test(name)) names.push(name.toLowerCase()); });
  const window = (key: '5h' | '7d') => {
    const pct = pctOf(headers.get(`${UNIFIED}${key}-utilization`));
    return pct === null ? null : { used_percentage: pct, resets_at: resetOf(headers.get(`${UNIFIED}${key}-reset`)) };
  };
  const five = window('5h');
  const seven = window('7d');
  return { limits: five || seven ? { five_hour: five, seven_day: seven } : null, names: names.sort() };
}

export interface SessionRuntime {
  readonly name: RuntimeName;
  /** Starts one session on the account's lane; null for a runtime whose sessions pull their work themselves. */
  readonly wake: ((target: FireTarget) => Promise<WakeOutcome>) | null;
  /** While this runtime is active, machines leave the work the cloud can do to it. */
  readonly holdsMachines: boolean;
}

export const ROUTINE_BETA = 'experimental-cc-routine-2026-04-01';
/** Failures in a row that switch to the fallback. */
export const FAIL_LIMIT = 2;
/** A woken session that has not taken a cloud pass this long after the wake never started. */
export const SILENT_WAKE_MS = 45 * 60_000;
/** While the primary is down, it is probed at most this often. */
export const PROBE_GAP_MS = 60 * 60_000;
const KEY = 'runtime_health';

export function routineRuntime(fetcher: typeof fetch = fetch): SessionRuntime {
  return {
    name: 'routine',
    holdsMachines: true,
    wake: async (target) => {
      try {
        const text = fireText(target);
        const response = await fetcher(target.url, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${target.token}`, 'anthropic-beta': ROUTINE_BETA,
            'anthropic-version': '2023-06-01', 'content-type': 'application/json',
          },
          // RT-0860: the fire text is this session's own prompt (firePrompt.ts); the saved routine prompt only defers to it.
          body: JSON.stringify(text ? { text } : {}),
        });
        const { limits, names } = readLimitHeaders(response.headers);
        const usage = { ...(limits ? { limits } : {}), ...(names.length ? { limitHeaders: names } : {}) };
        if (response.ok) return { ok: true, ...usage };
        return { ok: false, status: response.status, detail: (await response.text()).slice(0, 300), retryAfter: response.headers.get('retry-after'), ...usage };
      } catch (error) {
        // A network failure is a failed wake like any refusal; status 0 tells it apart.
        return { ok: false, status: 0, detail: String(error).slice(0, 300), retryAfter: null };
      }
    },
  };
}

export const machineRuntime: SessionRuntime = { name: 'machine', holdsMachines: false, wake: null };

export interface RuntimeHealth {
  /** Failed wakes in a row of the primary runtime. */
  failures: number;
  /** When the hub switched to the fallback; '' while the primary is active. */
  down_since: string;
  last_error: string;
  last_ok_at: string;
  /** Oldest successful wake no session has answered yet with a cloud pass; ''. */
  unanswered_since: string;
  last_probe_at: string;
}

const EMPTY: RuntimeHealth = { failures: 0, down_since: '', last_error: '', last_ok_at: '', unanswered_since: '', last_probe_at: '' };

export async function runtimeHealth(env: Env): Promise<RuntimeHealth> {
  const raw = await getSetting(env, KEY);
  if (!raw) return { ...EMPTY };
  try {
    return { ...EMPTY, ...(JSON.parse(raw) as Partial<RuntimeHealth>) };
  } catch (error) {
    // A broken value must not hide an outage: start over from a clean state and say so.
    console.error(JSON.stringify({ event: 'runtime_health_unreadable', error: String(error) }));
    return { ...EMPTY };
  }
}

async function save(env: Env, health: RuntimeHealth, now: number): Promise<void> {
  await setSetting(env, KEY, JSON.stringify(health), new Date(now).toISOString());
}

const vnDay = (now: number): string => new Date(now + 7 * 3600_000).toISOString().slice(0, 10);

/** Counts one session start of a runtime for its success rate. */
export async function countAttempt(env: Env, runtime: RuntimeName, ok: boolean, now: number): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO runtime_stats (day, runtime, attempts, ok, failed) VALUES (?1, ?2, 1, ?3, ?4)
     ON CONFLICT(day, runtime) DO UPDATE SET attempts = attempts + 1, ok = ok + excluded.ok, failed = failed + excluded.failed`,
  ).bind(vnDay(now), runtime, ok ? 1 : 0, ok ? 0 : 1).run();
}

function fail(health: RuntimeHealth, error: string, now: number): RuntimeHealth {
  const next = { ...health, failures: health.failures + 1, last_error: error.slice(0, 300) };
  if (next.failures >= FAIL_LIMIT && !next.down_since) {
    next.down_since = new Date(now).toISOString();
    console.error(JSON.stringify({ event: 'runtime_switched', from: 'routine', to: 'machine', error: next.last_error }));
  }
  return next;
}

/**
 * Records a wake of the primary runtime. A usage-limit refusal (429) is the account's, not the runtime's: it is
 * counted but neither fails nor clears the runtime.
 */
export async function recordWake(env: Env, outcome: WakeOutcome, now: number): Promise<void> {
  await countAttempt(env, 'routine', outcome.ok, now);
  if (!outcome.ok && outcome.status === 429) return;
  const health = await runtimeHealth(env);
  const at = new Date(now).toISOString();
  const next = outcome.ok
    ? { ...health, failures: 0, last_ok_at: at, unanswered_since: health.unanswered_since || at }
    : fail(health, `HTTP ${outcome.status} ${outcome.detail}`, now);
  await save(env, next, now);
}

/**
 * Brings the health up to date with what sessions did: a cloud pass taken after the oldest unanswered wake answers it
 * (and, while down, one taken after a probe ends the outage); a wake left unanswered past SILENT_WAKE_MS is a failure.
 * A limit reading pushed by a cloud session (machine `cloud-*`, RT-0699) since then answers the same way (RT-0706): a
 * session woken only to measure may find no work and take no pass. Machine and hub readings never count.
 */
export async function refreshRuntime(env: Env, now: number): Promise<RuntimeHealth> {
  const health = await runtimeHealth(env);
  if (!health.unanswered_since && !health.down_since) return health;
  const since = [health.unanswered_since, health.down_since ? health.last_probe_at : ''].filter(Boolean).sort()[0] ?? '';
  const row = since
    ? await env.DB.prepare(
      `SELECT MAX(at) AS at FROM (SELECT MAX(created_at) AS at FROM cloud_passes WHERE created_at >= ?1
         UNION ALL SELECT MAX(reading_at) AS at FROM claude_accounts WHERE reading_at >= ?1 AND machine LIKE 'cloud%')`,
    ).bind(since).first<{ at: string | null }>()
    : null;
  const answered = row?.at ?? '';
  let next = { ...health };
  if (answered) {
    next.unanswered_since = '';
    next.failures = 0;
    if (next.down_since && next.last_probe_at && answered >= next.last_probe_at) {
      console.warn(JSON.stringify({ event: 'runtime_recovered', runtime: 'routine', down_since: next.down_since }));
      next.down_since = '';
      next.last_error = '';
    }
  } else if (next.unanswered_since && now - Date.parse(next.unanswered_since) > SILENT_WAKE_MS) {
    next = fail({ ...next, unanswered_since: '' }, `phiên được đánh thức lúc ${next.unanswered_since} không gọi về hub`, now);
  }
  if (JSON.stringify(next) !== JSON.stringify(health)) await save(env, next, now);
  return next;
}

/**
 * The runtime that takes cloud-capable work now. While the primary is down, `probe` is true once per PROBE_GAP_MS: the
 * caller then wakes one routine session to see whether the primary is back.
 */
export async function activeRuntime(env: Env, now: number, fetcher: typeof fetch = fetch): Promise<{ runtime: SessionRuntime; probe: boolean }> {
  const health = await refreshRuntime(env, now);
  if (!health.down_since) return { runtime: routineRuntime(fetcher), probe: false };
  const probe = !health.last_probe_at || now - Date.parse(health.last_probe_at) >= PROBE_GAP_MS;
  return { runtime: probe ? routineRuntime(fetcher) : machineRuntime, probe };
}

export async function markProbe(env: Env, now: number): Promise<void> {
  await save(env, { ...(await runtimeHealth(env)), last_probe_at: new Date(now).toISOString() }, now);
}

/** True while the primary runtime is down: machines may take every request the cloud could do. */
export async function primaryDown(env: Env): Promise<boolean> {
  return (await runtimeHealth(env)).down_since !== '';
}

export interface RuntimeStatus {
  active: RuntimeName;
  health: RuntimeHealth;
  /** Last 7 Vietnam days per runtime: session starts tried, succeeded, failed, success rate (%). */
  week: { runtime: RuntimeName; attempts: number; ok: number; failed: number; success_pct: number | null }[];
  drills: { runtime: string; request_id: number | null; started_at: string; finished_at: string; outcome: string; latency_min: number | null; detail: string }[];
  /** Measured list price of machine sessions over 7 days (cloud sessions do not push usage; they run on the plan). */
  machine_list_cost_usd_7d: number;
  /** RT-1312: one line, whether the cloud takes work (setting cloud_dispatch_off). */
  cloud_dispatch: string;
}

export async function runtimeStatus(env: Env, now = Date.now()): Promise<RuntimeStatus> {
  const health = await runtimeHealth(env);
  const from = vnDay(now - 6 * 86_400_000);
  const { results: rows } = await env.DB.prepare(
    'SELECT runtime, SUM(attempts) AS attempts, SUM(ok) AS ok, SUM(failed) AS failed FROM runtime_stats WHERE day >= ? GROUP BY runtime',
  ).bind(from).all<{ runtime: RuntimeName; attempts: number; ok: number; failed: number }>();
  const { results: drills } = await env.DB.prepare(
    'SELECT runtime, request_id, started_at, finished_at, outcome, latency_min, detail FROM runtime_drills ORDER BY id DESC LIMIT 8',
  ).all<RuntimeStatus['drills'][number]>();
  const cost = await env.DB.prepare(
    "SELECT COALESCE(SUM(list_cost_usd), 0) AS usd FROM ai_session_usage WHERE day >= ? AND machine NOT LIKE 'cloud%'",
  ).bind(from).first<{ usd: number }>();
  return {
    active: health.down_since ? 'machine' : 'routine',
    health,
    week: rows.map((r) => ({ ...r, success_pct: r.attempts > 0 ? Math.round((r.ok / r.attempts) * 1000) / 10 : null })),
    drills,
    machine_list_cost_usd_7d: Math.round((cost?.usd ?? 0) * 100) / 100,
    cloud_dispatch: cloudOffLine(await cloudOffState(env, now)),
  };
}
