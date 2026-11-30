import { logSweepProjects } from '../deployment';
import type { Env } from '../env';
import type { Ctx } from './context';
import { fileAlert, type AlertOutcome } from './alertHooks';
import { getSetting, setSetting } from './settings';
import { redact } from './evidence';
import { TERMINAL_STATUSES } from '../shared';
import { recordLogSample } from './projectSlo';
import { DEFAULT_REASONS, extractSignals, maskPii, part, type LogLine, type LogSignal } from './logSignals';

/**
 * Log leg of the signal sweep (RT-1012, ADR 0070 amendment). In the same 30-minute slot as the console sweep the hub
 * reads the recent Fly logs of the apps registered for the watched projects (table `infra_apps`, the same mapping the
 * daily infrastructure review uses; roles app and demo) with the read-only org token it already holds
 * (`FLY_METRICS_TOKENS`, ADR 0026). Error lines, HTTP 5xx and listed reasons become signals keyed `logs/<app>/<route or
 * code>/<reason>`; each goes through `fileAlert`, so a repeating error is one request (repeats counted on it, a comment
 * at most hourly) and only a new key opens one. Capped per sweep, per day and per project; nothing here calls a model.
 */

export const LOG_MAX_APPS = 8;
export const LOG_MAX_LINES = 300;
/** Distinct signals handled per sweep. */
export const LOG_MAX_SIGNALS = 10;
/** New requests this leg may open per sweep, and per project per day. */
export const LOG_MAX_NEW = 3;
export const LOG_DAILY_NEW = 10;
/** An app whose logs cannot be read this many sweeps running is itself an incident. */
const READ_FAILS = 2;
const FETCH_MS = 10_000;

export interface LogReport { apps: string[]; skipped: string[]; signals: number; capped: number; filed: AlertOutcome[]; retired: string[] }
interface LogState { cursors: Record<string, string>; failures: Record<string, number>; day: string; created: Record<string, number> }
interface Source { app: string; org: string; project: string }

const emptyState = (): LogState => ({ cursors: {}, failures: {}, day: '', created: {} });

async function readState(env: Env): Promise<LogState> {
  const raw = await getSetting(env, 'log_sweep_state');
  try {
    return raw ? { ...emptyState(), ...(JSON.parse(raw) as Partial<LogState>) } : emptyState();
  } catch (error) {
    console.warn(JSON.stringify({ event: 'log_sweep_state_unreadable', error: String(error) }));
    return emptyState();
  }
}

/** Setting `log_sweep_projects`: comma list of project ids to watch (default: the var LOG_SWEEP_PROJECTS); "off" switches the leg off. */
export async function watchedProjects(env: Env): Promise<string[]> {
  const raw = (await getSetting(env, 'log_sweep_projects')).trim();
  if (raw.toLowerCase() === 'off') return [];
  const list = raw.split(',').map((s) => s.trim()).filter(Boolean);
  return list.length ? list : logSweepProjects(env);
}

/** Setting `log_sweep_reasons`: comma list of reasons that open a request even on a non-error line. */
async function watchedReasons(env: Env): Promise<string[]> {
  const list = (await getSetting(env, 'log_sweep_reasons')).split(',').map((s) => s.trim()).filter(Boolean);
  return list.length ? list : [...DEFAULT_REASONS];
}

async function sources(env: Env, projects: string[]): Promise<Source[]> {
  if (!projects.length) return [];
  const { results } = await env.DB.prepare(
    `SELECT a.app, a.fly_org AS org, a.project_id AS project FROM infra_apps a JOIN projects p ON p.id = a.project_id
     WHERE p.active = 1 AND a.role IN ('app', 'demo') AND a.project_id IN (${projects.map(() => '?').join(',')})
     ORDER BY a.project_id, a.app LIMIT ?`,
  ).bind(...projects, LOG_MAX_APPS).all<Source>();
  return results;
}

/** FLY_METRICS_TOKENS: JSON {org slug: token}. Null when unset (leg off, like the other optional integrations). */
function tokensOf(env: Env): Record<string, string> | null {
  if (!env.FLY_METRICS_TOKENS) return null;
  try {
    return JSON.parse(env.FLY_METRICS_TOKENS) as Record<string, string>;
  } catch (error) {
    console.error(JSON.stringify({ event: 'log_sweep_tokens_malformed', error: String(error) }));
    return null;
  }
}

/** Recent lines of one app from Fly's logs API, oldest first. Throws on a refused token or a failed call. */
export async function fetchLogs(app: string, token: string, fetcher: typeof fetch): Promise<LogLine[]> {
  const response = await fetcher(`https://api.fly.io/api/v1/apps/${encodeURIComponent(app)}/logs`, {
    headers: { Authorization: token.includes(' ') ? token : `FlyV1 ${token}`, Accept: 'application/json' },
    signal: AbortSignal.timeout(FETCH_MS),
  });
  if (!response.ok) throw new Error(`Fly logs ${app}: HTTP ${response.status}`);
  const body = (await response.json()) as { data?: Array<{ attributes?: { timestamp?: string; level?: string; message?: string } }> };
  return (body.data ?? [])
    .flatMap((d) => (d.attributes?.message && d.attributes.timestamp ? [{ timestamp: d.attributes.timestamp, level: d.attributes.level ?? '', message: d.attributes.message }] : []))
    .sort((a, b) => a.timestamp.localeCompare(b.timestamp))
    .slice(-LOG_MAX_LINES);
}

/**
 * RT-1063: Fly's logs API answers 401 (not 404) for an app that no longer exists, so a destroyed app looked like a
 * refused token. The Machines API answers 404 for it with the same read-only token; only that exact answer counts as
 * "gone". Any other answer or a failed call keeps the normal unreadable path.
 */
export async function appGone(app: string, token: string, fetcher: typeof fetch): Promise<boolean> {
  try {
    const response = await fetcher(`https://api.machines.dev/v1/apps/${encodeURIComponent(app)}`, {
      headers: { Authorization: token.includes(' ') ? token : `FlyV1 ${token}`, Accept: 'application/json' },
      signal: AbortSignal.timeout(FETCH_MS),
    });
    return response.status === 404;
  } catch (error) {
    console.warn(JSON.stringify({ event: 'log_sweep_gone_probe_failed', app, error: error instanceof Error ? error.name : 'Error' }));
    return false;
  }
}

/** An open request already holds this key: a repeat only counts, so the new-request cap does not apply to it. */
async function hasOpenIncident(env: Env, project: string, key: string): Promise<boolean> {
  const row = await env.DB.prepare(
    `SELECT 1 AS open FROM alert_incidents a JOIN requests r ON r.id = a.request_id
     WHERE a.project_id = ? AND a.fingerprint = ? AND a.request_id > 0 AND r.status NOT IN (${TERMINAL_STATUSES.map(() => '?').join(',')})`,
  ).bind(project, `signal:${key}`, ...TERMINAL_STATUSES).first();
  return Boolean(row);
}

function describe(s: LogSignal): string {
  return s.reason || (s.status ? `HTTP ${s.status}` : 'lỗi');
}

/**
 * The request is built only from whitelisted structured fields (app, status, normalised route without query, validated
 * reason/code, tenant slug, counts, times, exception class names). Raw log text never goes in: it stays in the Fly
 * logs, and the request names the app and the time window so a person or AI fetches it with the log tooling.
 */
const alertOf = (s: LogSignal) => ({
  severity: s.count >= 20 ? ('critical' as const) : ('warning' as const),
  title: maskPii(`Log ${s.app}: ${describe(s)}${s.route ? ` tại ${s.route}` : ''}`).slice(0, 150),
  tenant: s.tenant,
  signal: s.key,
  text: maskPii([
    'Hub phát hiện qua quét log Fly (RT-1012).',
    `app: ${s.app}`, `route: ${s.route || 'không rõ'}`, `reason: ${s.reason || describe(s)}`, s.status ? `status: ${s.status}` : '',
    s.classes.length ? `lớp lỗi: ${s.classes.join(', ')}` : '',
    `Số dòng trong lượt quét: ${s.count} (${s.firstAt} đến ${s.lastAt})`, `Khoá gom lặp: ${s.key}`,
    `Nội dung log không được chép vào yêu cầu (có thể chứa dữ liệu cá nhân). Xem log đầy đủ của app ${s.app} trong khoảng ${s.firstAt} đến ${s.lastAt} bằng công cụ log Fly (fly logs -a ${s.app}).`,
  ].filter(Boolean).join('\n')),
});

/** Only the error name and an HTTP status: a parse error or an upstream body may quote response text. */
function safeError(error: unknown, token: string): string {
  const name = error instanceof Error ? error.name : 'Error';
  const status = /\bHTTP (\d{3})\b/.exec(String(error))?.[1];
  return maskPii(redact(`${name}${status ? ` HTTP ${status}` : ''}`, [token])).slice(0, 80);
}

/** The log leg. `now` is the sweep's time; never throws for one app's failure (that app is reported skipped). */
export async function runLogSweep(env: Env, defer: Ctx['defer'], now: number, fetcher: typeof fetch = fetch): Promise<LogReport> {
  const report: LogReport = { apps: [], skipped: [], signals: 0, capped: 0, filed: [], retired: [] };
  const tokens = tokensOf(env);
  if (!tokens) return report;
  const apps = await sources(env, await watchedProjects(env));
  if (!apps.length) return report;
  const reasons = await watchedReasons(env);
  const state = await readState(env);
  const day = new Date(now).toISOString().slice(0, 10);
  if (state.day !== day) { state.day = day; state.created = {}; }
  // Failure counts of apps no longer swept (removed from infra_apps) would otherwise stay in the state forever.
  for (const app of Object.keys(state.failures)) if (!apps.some((a) => a.app === app)) delete state.failures[app];
  const found: Array<{ project: string; signal: LogSignal }> = [];

  let created = 0;
  try {
    for (const src of apps) {
      const token = tokens[src.org];
      if (!token) { report.skipped.push(`${src.app} (no token for ${src.org})`); continue; }
      try {
        const lines = await fetchLogs(src.app, token, fetcher);
        delete state.failures[src.app];
        report.apps.push(src.app);
        // RT-1167: error-rate leg of the project's SLO; only lines newer than the cursor, so a quiet app's old lines are never recounted.
        await recordLogSample(env, src.project, now, lines.filter((l) => l.timestamp > (state.cursors[src.app] ?? ''))).catch((error: unknown) => {
          console.error(JSON.stringify({ event: 'slo_log_sample_failed', app: src.app, error: String(error) }));
        });
        for (const signal of extractSignals(src.app, lines, reasons, state.cursors[src.app] ?? '')) found.push({ project: src.project, signal });
        const newest = lines.at(-1)?.timestamp;
        if (newest && newest > (state.cursors[src.app] ?? '')) state.cursors[src.app] = newest;
      } catch (error) {
        const text = safeError(error, token);
        if (/HTTP (401|403|404)$/.test(text) && (await appGone(src.app, token, fetcher))) {
          // Destroyed on Fly (RT-1063): stop watching it in every hub leg instead of raising a token incident.
          await env.DB.prepare('DELETE FROM infra_apps WHERE app = ? AND fly_org = ?').bind(src.app, src.org).run();
          delete state.failures[src.app];
          delete state.cursors[src.app];
          report.retired.push(src.app);
          console.warn(JSON.stringify({ event: 'log_sweep_app_gone', app: src.app, org: src.org, project: src.project }));
          continue;
        }
        console.warn(JSON.stringify({ event: 'log_sweep_unreadable', app: src.app, error: text }));
        report.skipped.push(`${src.app} (${text})`);
        state.failures[src.app] = (state.failures[src.app] ?? 0) + 1;
        if (state.failures[src.app] === READ_FAILS) {
          report.filed.push(await fileAlert(env, defer, src.project, {
            severity: 'warning', title: `Hub không đọc được log Fly của ${src.app}`, tenant: '', signal: `logs/${part(src.app, 28) || 'app'}/read_failed`,
            text: `Hai lượt quét liên tiếp không đọc được log.\nLỗi: ${text}\nKiểm tra khoá chỉ đọc của tổ chức Fly trong FLY_METRICS_TOKENS có quyền xem log (fly tokens create readonly).`,
          }, now));
        }
      }
    }

    found.sort((a, b) => b.signal.count - a.signal.count || a.signal.key.localeCompare(b.signal.key));
    report.signals = found.length;
    for (const [i, { project, signal }] of found.entries()) {
      const repeat = await hasOpenIncident(env, project, signal.key);
      const dailyFull = (state.created[project] ?? 0) >= LOG_DAILY_NEW;
      if (i >= LOG_MAX_SIGNALS || (!repeat && (created >= LOG_MAX_NEW || dailyFull))) {
        report.capped += 1;
        console.warn(JSON.stringify({ event: 'log_signal_capped', project, key: signal.key, count: signal.count }));
        continue;
      }
      const outcome = await fileAlert(env, defer, project, alertOf(signal), now);
      report.filed.push(outcome);
      if (outcome.created) { created += 1; state.created[project] = (state.created[project] ?? 0) + 1; }
    }
  } finally {
    // A fetch or fileAlert that throws anywhere in the loops must not forget the cursors and the requests already opened today.
    await setSetting(env, 'log_sweep_state', JSON.stringify(state), new Date(now).toISOString());
  }
  console.info(JSON.stringify({ event: 'log_sweep', apps: report.apps.length, skipped: report.skipped.length, signals: report.signals, capped: report.capped, opened: created, retired: report.retired.length }));
  return report;
}
