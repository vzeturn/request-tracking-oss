// Delivery performance report (RT-0161): loads requests, their events and logged work in the viewer's scope with three
// plain queries, then hands them to the pure calculations in performanceCalc.ts.
import { invalid } from '../env';
import { COUNTED_KINDS, type PerformanceReport } from '../shared';
import { canSeeBilling, scopedOrg, type Ctx } from './context';
import { DAY, computePerformance, vnDate, type PerfEventRow, type PerfLogRow, type PerfRequestRow } from './performanceCalc';

export interface PerformanceQuery { from?: string; to?: string; project?: string }

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const DEFAULT_DAYS = 84; // twelve weeks
const MAX_DAYS = 366;

const vnMidnight = (date: string): number => Date.parse(`${date}T00:00:00+07:00`);

export interface PerfRange { from: string; to: string; start: number; end: number }

/** The window [from 00:00, to 24:00) in Vietnam time; twelve weeks up to today when not given. */
export function parseRange(query: PerformanceQuery, now: number): PerfRange {
  const to = query.to?.trim() || vnDate(now);
  if (!DATE.test(to) || Number.isNaN(vnMidnight(to))) throw invalid('Ngày kết thúc phải có dạng YYYY-MM-DD.', { to: 'Ngày không hợp lệ.' });
  const from = query.from?.trim() || vnDate(vnMidnight(to) - (DEFAULT_DAYS - 1) * DAY);
  if (!DATE.test(from) || Number.isNaN(vnMidnight(from))) throw invalid('Ngày bắt đầu phải có dạng YYYY-MM-DD.', { from: 'Ngày không hợp lệ.' });
  const start = vnMidnight(from);
  const end = vnMidnight(to) + DAY;
  if (start >= end) throw invalid('Ngày bắt đầu phải trước ngày kết thúc.', { from: 'Chọn ngày sớm hơn ngày kết thúc.' });
  if (end - start > MAX_DAYS * DAY) throw invalid('Chọn khoảng tối đa 1 năm.', { from: 'Khoảng thời gian tối đa 366 ngày.' });
  return { from, to, start, end };
}

/** The shared WHERE tail: same organisation scope as the request list, merged requests left out. */
function scope(ctx: Ctx, project: string | null): { sql: string; binds: unknown[] } {
  const parts = ['r.merged_into IS NULL'];
  const binds: unknown[] = [];
  const org = scopedOrg(ctx);
  if (org !== null) { parts.push('p.org = ?'); binds.push(org); }
  if (project) { parts.push('r.project_id = ?'); binds.push(project); }
  return { sql: parts.join(' AND '), binds };
}

export async function performanceReport(ctx: Ctx, query: PerformanceQuery = {}): Promise<PerformanceReport> {
  const now = Date.now();
  const range = parseRange(query, now);
  const project = query.project?.trim() || null;
  const until = new Date(range.end).toISOString();
  const where = scope(ctx, project);
  const db = ctx.env.DB;
  const base = 'FROM requests r JOIN projects p ON p.id = r.project_id';

  const requests = await db.prepare(
    `SELECT r.id, r.type, r.created_at, r.started_at, r.delivered_at, r.planned_date, r.desired_date
     ${base} WHERE ${where.sql} AND r.created_at < ? ORDER BY r.id`,
  ).bind(...where.binds, until).all<PerfRequestRow>();
  const events = await db.prepare(
    `SELECT e.request_id, e.kind, e.detail, e.created_at
     FROM events e JOIN requests r ON r.id = e.request_id JOIN projects p ON p.id = r.project_id
     WHERE ${where.sql} AND e.created_at < ?
       AND (e.kind LIKE 'action:%' OR e.kind IN ('created_owner_direct', 'waiting', 'resumed', 'answered'))
     ORDER BY e.request_id, e.created_at, e.id`,
  ).bind(...where.binds, until).all<PerfEventRow>();
  const billing = canSeeBilling(ctx);
  const logs = billing
    ? (await db.prepare(
      `SELECT w.request_id, SUM(w.hours) AS hours, SUM(w.amount_vnd) AS amount_vnd
       FROM work_logs w JOIN requests r ON r.id = w.request_id JOIN projects p ON p.id = r.project_id
       WHERE ${where.sql} AND w.kind IN (${COUNTED_KINDS.map(() => '?').join(', ')})
       GROUP BY w.request_id`,
    ).bind(...where.binds, ...COUNTED_KINDS).all<PerfLogRow>()).results
    : [];

  const figures = computePerformance({
    requests: requests.results, events: events.results, logs,
    start: range.start, end: range.end, now, billing,
  });
  return {
    from: range.from, to: range.to, project, generated_at: new Date(now).toISOString(),
    weeks: (range.end - range.start) / (7 * DAY), ...figures,
  };
}
