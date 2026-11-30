import { forbidden } from '../env';
import { ACTIONS } from '../shared';
import { isStaff, type Ctx } from './context';
import { ACCEPTOR } from './aiLoop';
import { AUTONOMY_DEFINITIONS, type AutonomyDefinition } from './autonomyDefs';
import { computeWeek, hoursInStatus, isoWeekLabel, movesToAccepted, type AutonomyItem, type AutonomyMetrics } from './autonomyCalc';
import { DAY, buildHistory, vnDate, weekStart, type PerfEventRow, type PerfRequestRow } from './performanceCalc';

/**
 * Autonomy board (RT-0505): six metrics per ISO week (Monday 00:00 Vietnam time, UTC+7, to the next), per project and
 * for all projects, from D1 only. Metric definitions: autonomyDefs.ts and docs/METRICS.md (with the SQL to reproduce a week).
 * Weeks are listed newest first; the current week is partial (open waits are cut at now).
 */
export const DEFAULT_WEEKS = 8;
export const MAX_WEEKS = 26;

export interface AutonomyWeek {
  week: string; start: string; end: string;
  byProject: Record<string, AutonomyMetrics>;
  all: AutonomyMetrics;
}
export interface AutonomyReport { project: string | null; weeks: AutonomyWeek[]; definitions: AutonomyDefinition[] }

interface ReqRow extends PerfRequestRow { project_id: string; priority: string; severity: string | null }
interface EventRow extends PerfEventRow { actor: string }
interface LogRow { project_id: string; amount_vnd: number; created_at: string }
interface UsageRow { cost_usd: number; created_at: string }

export interface AutonomyQuery { project?: string; weeks?: number; now?: number }

interface WindowRows { requests: ReqRow[]; events: EventRow[]; logs: LogRow[]; usage: UsageRow[] }

/** Every row the metrics of [startIso, endIso) need, for one project or all (usage cost only hub-wide). */
async function loadWindow(ctx: Ctx, startIso: string, endIso: string, project: string | null): Promise<WindowRows> {
  const db = ctx.env.DB;
  const scope = project ? 'AND r.project_id = ?' : '';
  const binds = project ? [project] : [];
  const requests = (await db.prepare(
    `SELECT r.id, r.type, r.project_id, r.priority, r.severity, r.created_at, r.started_at, r.delivered_at, r.planned_date, r.desired_date
       FROM requests r
      WHERE r.created_at < ? AND (r.updated_at >= ? OR r.waiting_on <> '') ${scope} ORDER BY r.id`,
  ).bind(endIso, startIso, ...binds).all<ReqRow>()).results;
  const events = (await db.prepare(
    `SELECT e.request_id, e.actor, e.kind, e.detail, e.created_at
       FROM events e JOIN requests r ON r.id = e.request_id
      WHERE r.created_at < ? AND (r.updated_at >= ? OR r.waiting_on <> '') ${scope} AND e.created_at < ?
        AND (e.kind LIKE 'action:%' OR e.kind IN ('created_owner_direct', 'waiting', 'resumed', 'answered', 'self_check'))
      ORDER BY e.request_id, e.created_at, e.id`,
  ).bind(endIso, startIso, ...binds, endIso).all<EventRow>()).results;
  const logs = (await db.prepare(
    `SELECT project_id, amount_vnd, created_at FROM work_logs
      WHERE kind = 'ai' AND created_at >= ? AND created_at < ? ${project ? 'AND project_id = ?' : ''}`,
  ).bind(startIso, endIso, ...binds).all<LogRow>()).results;
  const usage = project ? [] : (await db.prepare('SELECT cost_usd, created_at FROM ai_usage WHERE created_at >= ? AND created_at < ?')
    .bind(startIso, endIso).all<UsageRow>()).results;
  return { requests, events, logs, usage };
}

/** Each request's history (open waits cut at `until`) and who accepted or sent it back. */
function itemsOf(requests: ReqRow[], events: EventRow[], until: number): AutonomyItem[] {
  const byRequest = new Map<number, EventRow[]>();
  for (const e of events) byRequest.set(e.request_id, [...(byRequest.get(e.request_id) ?? []), e]);
  return requests.map((row) => {
    const own = byRequest.get(row.id) ?? [];
    const ai = (kind: string): number[] => own.filter((e) => e.kind === kind && e.actor === ACCEPTOR.name).map((e) => Date.parse(e.created_at));
    const history = buildHistory(row, own, until);
    const directDelivers = own.filter((e) => e.kind === 'action:deliver' && movesToAccepted(e.kind, e.detail)).map((e) => Date.parse(e.created_at));
    // confirmDelivery closes a delivered request with a self_check event ("… → Hoàn tất (đã tự kiểm tra)"): a status change
    // buildHistory does not read. When it is the request's last status change the request is accepted at that moment, and the
    // delivery it follows was accepted without a person. A self_check that only asks the partner to check changes nothing.
    const statusEvents = own.filter((e) => (e.kind === 'self_check' ? movesToAccepted(e.kind, e.detail) : e.kind.startsWith('action:') && (ACTIONS as readonly string[]).includes(e.kind.slice(7))));
    const last = statusEvents[statusEvents.length - 1];
    if (last?.kind === 'self_check') history.accepted = Date.parse(last.created_at);
    for (const e of statusEvents) {
      if (e.kind !== 'self_check') continue;
      const at = Date.parse(e.created_at);
      const delivery = [...history.delivers].reverse().find((d) => d <= at);
      if (delivery !== undefined) directDelivers.push(delivery);
    }
    return {
      project_id: row.project_id, history,
      incident: row.type === 'bug' && (['high', 'urgent'].includes(row.priority) || ['critical', 'blocker'].includes(row.severity ?? '')),
      aiAccepts: ai('action:accept'), aiSendBacks: ai('action:reopen'), directDelivers,
    };
  });
}

export async function autonomyMetrics(ctx: Ctx, query: AutonomyQuery = {}): Promise<AutonomyReport> {
  if (!isStaff(ctx)) throw forbidden();
  const now = query.now ?? Date.now();
  const weeks = Math.min(MAX_WEEKS, Math.max(1, Math.floor(Number(query.weeks)) || DEFAULT_WEEKS));
  const project = query.project?.trim() || null;
  const end = weekStart(now) + 7 * DAY;
  const start = end - weeks * 7 * DAY;
  const { requests, events, logs, usage } = await loadWindow(ctx, new Date(start).toISOString(), new Date(end).toISOString(), project);
  const items = itemsOf(requests, events, Math.min(end, now));

  const out: AutonomyWeek[] = [];
  for (let i = weeks - 1; i >= 0; i -= 1) {
    const from = end - (i + 1) * 7 * DAY;
    const to = from + 7 * DAY;
    const inWeek = (iso: string): boolean => { const t = Date.parse(iso); return t >= from && t < to; };
    const weekLogs = logs.filter((l) => inWeek(l.created_at));
    const usd = usage.filter((u) => inWeek(u.created_at)).reduce((s, u) => s + u.cost_usd, 0);
    const ids = [...new Set([...items.map((it) => it.project_id), ...weekLogs.map((l) => l.project_id)])].sort();
    const byProject: Record<string, AutonomyMetrics> = {};
    for (const id of ids) {
      byProject[id] = computeWeek(items.filter((it) => it.project_id === id), from, to,
        weekLogs.filter((l) => l.project_id === id).reduce((s, l) => s + l.amount_vnd, 0), null);
    }
    out.push({
      week: isoWeekLabel(vnDate(from)), start: new Date(from).toISOString(), end: new Date(to).toISOString(),
      byProject, all: computeWeek(items, from, to, weekLogs.reduce((s, l) => s + l.amount_vnd, 0), project ? null : usd),
    });
  }
  return { project, weeks: out.reverse(), definitions: AUTONOMY_DEFINITIONS };
}

export const FLOW_DAYS = 7;
export interface FlowReport {
  days: number; start: string; end: string; metrics: AutonomyMetrics;
  /** Hours in "needs info" (waiting on the requester), which the waiting sides do not count. */
  needs_info_hours: number;
}

/**
 * The last FLOW_DAYS days up to now, hub-wide, with the autonomy board's own maths (RT-0862: the "Hôm nay" tiles of
 * hours waiting by party, p90 lead time and the sent-back rate). Same queries and definitions as autonomyMetrics.
 */
export async function recentFlow(ctx: Ctx, now = Date.now()): Promise<FlowReport> {
  if (!isStaff(ctx)) throw forbidden();
  const start = now - FLOW_DAYS * DAY;
  const { requests, events, logs, usage } = await loadWindow(ctx, new Date(start).toISOString(), new Date(now).toISOString(), null);
  const items = itemsOf(requests, events, now);
  const metrics = computeWeek(items, start, now, logs.reduce((s, l) => s + l.amount_vnd, 0), usage.reduce((s, u) => s + u.cost_usd, 0));
  return {
    days: FLOW_DAYS, start: new Date(start).toISOString(), end: new Date(now).toISOString(), metrics,
    needs_info_hours: hoursInStatus(items, 'needs_info', start, now),
  };
}
