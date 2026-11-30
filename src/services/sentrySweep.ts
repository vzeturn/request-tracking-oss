import type { Env } from '../env';
import type { Ctx } from './context';
import { fileAlert, type AlertOutcome } from './alertHooks';
import { getSetting } from './settings';
import { maskPii, part } from './logSignals';
import { TERMINAL_STATUSES } from '../shared';

declare module '../env' {
  interface Env {
    /** Sentry API token with project:read + event:read (Worker secret); unset = the Sentry leg is off. */
    SENTRY_AUTH_TOKEN?: string;
    /** Sentry organisation slug (default sr-l6) and region base URL (default https://de.sentry.io). */
    SENTRY_ORG?: string;
    SENTRY_URL?: string;
  }
}

/**
 * Sentry leg of the signal sweep (RT-1168, ADR 0144). Every 30-minute slot the hub lists the unresolved Sentry issues
 * seen in the last hour for each mapped project (setting `sentry_projects`: JSON {RT project id: Sentry project slug},
 * default only the hub itself), reads the latest event of each for its request id and stack frames, and files one
 * alert per issue (key `sentry/<project>/<short id>`), so a repeating error is one request carrying the request id and
 * the in-app stack. Request text is built from whitelisted fields (error type, culprit, level, counts, frames) and
 * masked; Sentry's own scrubber already ran. Capped per sweep. Nothing here calls a model.
 */

export const SENTRY_MAX_ISSUES = 10;
export const SENTRY_MAX_NEW = 3;
const MAX_FRAMES = 6;
const FETCH_MS = 10_000;
const DEFAULT_MAP: Record<string, string> = { 'request-tracking': 'request-tracking' };
/** The request id the apps put on every response and log line (X-Request-Id): a sane identifier or nothing. */
const REQUEST_ID = /^[A-Za-z0-9_.:-]{8,128}$/;

export interface SentryReport { projects: string[]; skipped: string[]; issues: number; capped: number; filed: AlertOutcome[] }
interface Issue { id: string; shortId: string; title: string; culprit: string; level: string; count: string; firstSeen: string; lastSeen: string; permalink: string }
interface Frame { function?: string; filename?: string; lineno?: number; in_app?: boolean }
interface SentryEvent { tags?: Array<{ key: string; value: string }>; entries?: Array<{ type: string; data?: { values?: Array<{ type?: string; stacktrace?: { frames?: Frame[] } }> } }> }

/** Setting `sentry_projects`; "off" switches the leg off. Malformed JSON falls back to the default and says so. */
export async function sentryMap(env: Env): Promise<Record<string, string>> {
  const raw = (await getSetting(env, 'sentry_projects')).trim();
  if (!raw) return DEFAULT_MAP;
  if (raw.toLowerCase() === 'off') return {};
  try {
    const map = JSON.parse(raw) as Record<string, unknown>;
    return Object.fromEntries(Object.entries(map).filter((e): e is [string, string] => typeof e[1] === 'string' && /^[a-z0-9_-]{1,60}$/.test(e[1])));
  } catch (error) {
    console.error(JSON.stringify({ event: 'sentry_sweep_map_malformed', error: String(error) }));
    return DEFAULT_MAP;
  }
}

async function call<T>(env: Env, path: string, fetcher: typeof fetch): Promise<T> {
  const base = (env.SENTRY_URL || 'https://de.sentry.io').replace(/\/+$/, '');
  const response = await fetcher(`${base}/api/0/${path}`, {
    headers: { Authorization: `Bearer ${env.SENTRY_AUTH_TOKEN}`, Accept: 'application/json' },
    signal: AbortSignal.timeout(FETCH_MS),
  });
  if (!response.ok) throw new Error(`Sentry ${path.split('?')[0]}: HTTP ${response.status}`);
  return (await response.json()) as T;
}

/** Request id tag and the in-app frames (innermost first) of one event. */
export function readEvent(event: SentryEvent): { requestId: string; frames: string[]; type: string } {
  const tag = event.tags?.find((t) => t.key === 'request_id')?.value ?? '';
  const exception = event.entries?.find((e) => e.type === 'exception')?.data?.values?.at(-1);
  const frames = (exception?.stacktrace?.frames ?? []).filter((f) => f.in_app !== false && f.filename).reverse().slice(0, MAX_FRAMES)
    .map((f) => `${(f.function ?? '?').slice(0, 60)} (${(f.filename ?? '').replace(/^.*?(src\/|web\/)/, '$1').slice(0, 80)}:${f.lineno ?? 0})`);
  const type = /^[A-Za-z][A-Za-z0-9_.]{2,60}$/.test(exception?.type ?? '') ? exception!.type! : '';
  return { requestId: REQUEST_ID.test(tag) ? tag : '', frames, type };
}

/** An open request already holds this key: a repeat only counts, so the new-request cap does not apply to it. */
async function hasIncident(env: Env, project: string, key: string): Promise<boolean> {
  const row = await env.DB.prepare(
    `SELECT 1 AS open FROM alert_incidents a JOIN requests r ON r.id = a.request_id
     WHERE a.project_id = ? AND a.fingerprint = ? AND a.request_id > 0 AND r.status NOT IN (${TERMINAL_STATUSES.map(() => '?').join(',')})`,
  ).bind(project, `signal:${key}`, ...TERMINAL_STATUSES).first();
  return Boolean(row);
}

export async function runSentrySweep(env: Env, defer: Ctx['defer'], now: number, fetcher: typeof fetch = fetch): Promise<SentryReport> {
  const report: SentryReport = { projects: [], skipped: [], issues: 0, capped: 0, filed: [] };
  if (!env.SENTRY_AUTH_TOKEN) return report;
  const org = env.SENTRY_ORG || 'sr-l6';
  let created = 0;
  for (const [project, slug] of Object.entries(await sentryMap(env))) {
    try {
      const issues = await call<Issue[]>(env, `projects/${encodeURIComponent(org)}/${encodeURIComponent(slug)}/issues/?query=${encodeURIComponent('is:unresolved')}&statsPeriod=1h&limit=${SENTRY_MAX_ISSUES}`, fetcher);
      report.projects.push(project);
      for (const issue of issues) {
        report.issues += 1;
        const key = `sentry/${part(project, 28)}/${part(issue.shortId, 30) || part(issue.id, 20)}`;
        if (!(await hasIncident(env, project, key)) && created >= SENTRY_MAX_NEW) { report.capped += 1; continue; }
        const event = readEvent(await call<SentryEvent>(env, `issues/${encodeURIComponent(issue.id)}/events/latest/`, fetcher).catch((error: unknown) => {
          console.warn(JSON.stringify({ event: 'sentry_event_unreadable', project, issue: issue.shortId, error: error instanceof Error ? error.name : 'Error' }));
          return {} as SentryEvent;
        }));
        const outcome = await fileAlert(env, defer, project, {
          severity: issue.level === 'fatal' || Number(issue.count) >= 20 ? 'critical' : 'warning',
          title: maskPii(`Sentry ${project}: ${event.type || 'lỗi chưa rõ loại'}`).slice(0, 150),
          tenant: '',
          signal: key,
          // The request id is validated against REQUEST_ID and must stay readable (maskPii would turn a UUID's digit run into [number]).
          text: [maskPii([
            'Hub phát hiện qua Sentry (RT-1168).',
            `loại lỗi: ${event.type || 'chưa rõ'}`,
            `mức: ${issue.level}`, `số lần: ${issue.count} (${issue.firstSeen} đến ${issue.lastSeen})`,
            event.frames.length ? `stack (trong ứng dụng):\n${event.frames.map((f) => `  ${f}`).join('\n')}` : '',
            `Sentry: ${issue.permalink}`, `Khoá gom lặp: ${key}`,
          ].filter(Boolean).join('\n')),
          event.requestId ? `requestId: ${event.requestId} (tìm trong log: request_id)` : 'requestId: không có trong sự kiện này'].join('\n'),
        }, now);
        report.filed.push(outcome);
        if (outcome.created) created += 1;
      }
    } catch (error) {
      const text = `${error instanceof Error ? error.name : 'Error'} ${/HTTP \d{3}/.exec(String(error))?.[0] ?? ''}`.trim();
      console.warn(JSON.stringify({ event: 'sentry_sweep_unreadable', project, error: text }));
      report.skipped.push(`${project} (${text})`);
    }
  }
  console.info(JSON.stringify({ event: 'sentry_sweep', projects: report.projects.length, skipped: report.skipped.length, issues: report.issues, capped: report.capped, opened: created }));
  return report;
}
