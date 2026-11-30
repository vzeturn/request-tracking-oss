import type { Env } from '../env';
import { redact } from '../services/githubKnowledge';
import { requestCode } from '../shared';
import type { McpResult } from './inspectEvidence';
import { activeAlertSql } from '../services/alertLifecycle';

/**
 * `alert_list` of the read-only inspection console (RT-0721, for RT-0640): the alert incidents a project's product
 * posted to the hub's alert hook (ADR 0046) that were still active in the last N days. One row per alert fingerprint:
 * the title, where it came from (the fields the alert text names: module, worker, environment, tenant, signal),
 * how often it fired, when it first appeared and fired last, and the incident request that tracks it. Rows closed by the
 * quiet window or folded onto another row of the same cause (RT-0728) are not active: they are left out and only counted
 * in `closed_in_window`. Read only; the alert text is redacted and clipped, every call is written to inspect_reads. The
 * assistants may call it when the project's tool policy lists it in read_tools, like every inspect tool.
 */

const PROJECT_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const DAYS_DEFAULT = 7;
const DAYS_MAX = 30;
const LIMIT_DEFAULT = 50;
const LIMIT_MAX = 100;
const EXCERPT_MAX = 700;
const SOURCE_KEYS = /^\s*(module|worker|env|environment|source|component|service|tenant|signal)\s*[:=]\s*(.{1,120})$/i;

export const ALERT_TOOLS = [
  {
    name: 'alert_list',
    description: 'The active product alerts of one project (alert hook, ADR 0046): per alert its fingerprint, title, source fields named in '
      + 'the alert text (module, worker, environment, tenant, signal), how many times it fired, first and last time seen, and the tracking '
      + 'request with its status. "Active" = fired within the last `days` (default 7, max 30) and not closed (no recurrence for the quiet '
      + 'window: by default 72 h once its request is closed, 12 days while it is open; or folded onto the row of the same cause), the '
      + 'same definition as the goal metric "active product alerts (7 days)"; `closed_in_window` counts the closed ones. Newest '
      + 'last-seen first. Alert text is redacted and clipped. Read only.',
    inputSchema: {
      type: 'object', additionalProperties: false, required: ['project'],
      properties: {
        project: { type: 'string', description: 'Project id, e.g. "shop-api".' },
        days: { type: 'number', description: `Window in days, 1-${DAYS_MAX} (default ${DAYS_DEFAULT}).` },
        limit: { type: 'number', description: `How many alerts, 1-${LIMIT_MAX} (default ${LIMIT_DEFAULT}).` },
      },
    },
  },
] as const;

const json = (value: unknown, isError = false): McpResult =>
  ({ content: [{ type: 'text', text: JSON.stringify(value, null, 1) }], ...(isError ? { isError } : {}) });

async function logRead(env: Env, detail: string, found: boolean): Promise<void> {
  await env.DB.prepare('INSERT INTO inspect_reads (request_id, tool, attachment_id, actor, created_at) VALUES (?, ?, ?, ?, ?)')
    .bind(0, 'alert_list', detail.slice(0, 300), 'inspect', new Date().toISOString()).run();
  console.log(JSON.stringify({ event: 'inspect_read', request: 0, tool: 'alert_list', detail: detail.slice(0, 300), found }));
}

const clamp = (value: unknown, fallback: number, max: number): number => {
  const n = Math.trunc(Number(value));
  return Number.isFinite(n) && n >= 1 ? Math.min(n, max) : fallback;
};

interface Row {
  fingerprint: string; request_id: number; count: number; first_at: string; last_at: string;
  title: string | null; status: string | null; description: string | null;
}

/** The alert text the hub fenced into the incident request (alertHooks.incidentBody), without the fence. */
function alertText(description: string): string {
  const fenced = /Nội dung cảnh báo:\n```\n([\s\S]*?)\n```/.exec(description);
  return fenced ? fenced[1]! : '';
}

function sources(text: string): Record<string, string> {
  const found: Record<string, string> = {};
  for (const line of text.split('\n')) {
    const hit = SOURCE_KEYS.exec(line);
    const key = hit?.[1]?.toLowerCase();
    if (key && !(key in found)) found[key] = redact(hit![2]!.trim());
  }
  return found;
}

async function alertList(env: Env, args: Record<string, unknown>): Promise<McpResult> {
  const project = typeof args.project === 'string' ? args.project.trim() : '';
  if (!PROJECT_RE.test(project)) {
    await logRead(env, 'invalid', false);
    return json({ code: 'INVALID', message: 'project is required, a project id such as "shop-api".' }, true);
  }
  const known = await env.DB.prepare('SELECT 1 AS ok FROM projects WHERE id = ?').bind(project).first('ok');
  if (!known) {
    await logRead(env, project, false);
    return json({ code: 'NOT_FOUND', message: `No project ${project}.` }, true);
  }
  const days = clamp(args.days, DAYS_DEFAULT, DAYS_MAX);
  const limit = clamp(args.limit, LIMIT_DEFAULT, LIMIT_MAX);
  const since = new Date(Date.now() - days * 86_400_000).toISOString();
  const counts = await env.DB.prepare(
    `SELECT COALESCE(SUM(CASE WHEN ${activeAlertSql()} THEN 1 ELSE 0 END), 0) AS active, COUNT(*) AS seen
       FROM alert_incidents WHERE project_id = ? AND last_at >= ?`,
  ).bind(project, since).first<{ active: number; seen: number }>();
  const total = Number(counts?.active ?? 0);
  const { results } = await env.DB.prepare(
    `SELECT a.fingerprint, a.request_id, a.count, a.first_at, a.last_at, r.title, r.status, r.description
       FROM alert_incidents a LEFT JOIN requests r ON r.id = a.request_id
      WHERE a.project_id = ? AND a.last_at >= ? AND ${activeAlertSql('a')} ORDER BY a.last_at DESC LIMIT ?`,
  ).bind(project, since, limit).all<Row>();
  await logRead(env, `${project}:${days}d`, true);
  return json({
    project, window_days: days, since, active_total: total, closed_in_window: Number(counts?.seen ?? 0) - total, returned: results.length,
    alerts: results.map((row) => {
      const text = alertText(row.description ?? '');
      return {
        fingerprint: redact(row.fingerprint).slice(0, 300),
        title: row.title ? redact(row.title) : '',
        source: sources(text),
        count: Number(row.count),
        first_at: row.first_at,
        last_at: row.last_at,
        request: row.request_id ? { code: requestCode(Number(row.request_id)), status: row.status ?? 'unknown' } : null,
        excerpt: redact(text).slice(0, EXCERPT_MAX),
      };
    }),
    checked_at: new Date().toISOString(),
  });
}

/** Runs the alert tool; undefined when `name` is not one of them. Needs no request. */
export async function callAlertTool(env: Env, name: string, args: Record<string, unknown>): Promise<McpResult | undefined> {
  return name === 'alert_list' ? alertList(env, args) : undefined;
}
