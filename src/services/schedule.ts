import type { Env } from '../env';
import { isEmergency } from '../shared';
import { systemCtx, tellSlips, type SlipRow } from './slipNotice';

/** The nightly replan mails a slip only from this many days, so small daily moves do not flood the requester. */
const SLIP_MAIL_DAYS = 2;

type Row = Record<string, unknown>;

const VN_MS = 7 * 3_600_000;
const DEFAULT_HOURS_PER_DAY = 6;
/** Hours assumed for a request nobody has estimated yet (neither a person nor the pre-review). */
const UNKNOWN_HOURS = 4;
const RANK: Record<string, number> = { urgent: 0, high: 1, normal: 2, low: 3 };

export interface PlanItem {
  id: number; status: string; priority: string; severity?: string | null; desired_date: string | null; created_at: string;
  /** Hours still to do. */
  remaining: number;
}

/** Confirmed emergencies jump the whole queue; a request still waiting for approval has not been confirmed yet. */
const jumps = (item: PlanItem): boolean => item.status !== 'submitted' && isEmergency(item.priority, item.severity);

/** Monday to Saturday, the usual working week in Vietnam. */
const isWorkday = (day: Date): boolean => day.getUTCDay() !== 0;
const iso = (day: Date): string => day.toISOString().slice(0, 10);

/**
 * Lays the open work out on the calendar, one queue for the whole team: confirmed emergencies first (ADR 0019), then
 * requests already under way, then by
 * priority, the requester's wished date and arrival. Each request takes its remaining hours from the days in turn;
 * its planned date is the day its last hour lands on. Pure, so the order can be checked without a database.
 */
export function plan(items: PlanItem[], now: number, hoursPerDay: number): Map<number, string> {
  const queue = [...items].sort((a, b) =>
    Number(jumps(b)) - Number(jumps(a))
    || Number(b.status === 'in_progress') - Number(a.status === 'in_progress')
    || (RANK[a.priority] ?? 2) - (RANK[b.priority] ?? 2)
    || (a.desired_date ?? '9999').localeCompare(b.desired_date ?? '9999')
    || a.created_at.localeCompare(b.created_at));
  const day = new Date(`${new Date(now + VN_MS).toISOString().slice(0, 10)}T00:00:00Z`);
  while (!isWorkday(day)) day.setUTCDate(day.getUTCDate() + 1);
  let free = hoursPerDay;
  const planned = new Map<number, string>();
  for (const item of queue) {
    let left = Math.max(0.5, item.remaining);
    for (;;) {
      const take = Math.min(left, free);
      left -= take;
      free -= take;
      if (left <= 1e-9) break;
      do day.setUTCDate(day.getUTCDate() + 1); while (!isWorkday(day));
      free = hoursPerDay;
    }
    planned.set(item.id, iso(day));
  }
  return planned;
}

/**
 * Cron job (ADR 0017): keeps the planned delivery date of every open request in line with the queue. Dates set by a
 * person or a session (`planned_by = 'manual'`) are left alone but still take their place in the queue. Writes only
 * what changed and never touches `updated_at`, so moving a date is not an edit.
 */
export async function replan(env: Env, now: number): Promise<{ open: number; moved: number }> {
  const { results } = await env.DB.prepare(
    `SELECT r.id, r.status, r.priority, r.severity, r.desired_date, r.created_at, r.planned_date, r.planned_by, r.estimate_hours, r.told_planned_date,
       (SELECT t.estimate_hours FROM triage t WHERE t.request_id = r.id AND t.state = 'ok' ORDER BY t.created_at DESC LIMIT 1) AS ai_hours,
       (SELECT COALESCE(SUM(w.hours), 0) FROM work_logs w WHERE w.request_id = r.id AND w.kind IN ('labor', 'design')) AS logged
     FROM requests r WHERE r.status IN ('submitted', 'approved', 'in_progress')`,
  ).all<Row>();
  const hoursPerDay = Number(env.PLAN_HOURS_PER_DAY) > 0 ? Number(env.PLAN_HOURS_PER_DAY) : DEFAULT_HOURS_PER_DAY;
  const items: PlanItem[] = results.map((r) => ({
    id: r.id as number, status: r.status as string, priority: r.priority as string, severity: (r.severity as string | null) ?? null,
    desired_date: (r.desired_date as string | null) ?? null, created_at: r.created_at as string,
    remaining: ((r.estimate_hours as number | null) ?? (r.ai_hours as number | null) ?? UNKNOWN_HOURS) - ((r.logged as number) ?? 0),
  }));
  const planned = plan(items, now, hoursPerDay);
  const updates = results
    .filter((r) => r.planned_by !== 'manual' && planned.get(r.id as number) !== r.planned_date)
    .map((r) => env.DB.prepare(`UPDATE requests SET planned_date = ?, planned_by = 'ai' WHERE id = ? AND planned_by <> 'manual'`)
      .bind(planned.get(r.id as number)!, r.id));
  if (updates.length) await env.DB.batch(updates);
  if (updates.length) console.info(JSON.stringify({ event: 'replan_done', open: items.length, moved: updates.length, hours_per_day: hoursPerDay }));
  // A date that slipped two days or more past what the requester was told is e-mailed (RT-0234).
  const pending: Promise<unknown>[] = [];
  const slips: SlipRow[] = results.filter((r) => r.planned_by !== 'manual').map((r) => ({
    id: r.id as number, status: r.status as string, told: (r.told_planned_date as string | null) ?? null, next: planned.get(r.id as number) ?? null,
  }));
  const told = await tellSlips(systemCtx(env, pending), slips, SLIP_MAIL_DAYS, 'hàng đợi công việc thay đổi (việc gấp hơn chen trước hoặc khối lượng thực tế lớn hơn ước tính).');
  await Promise.allSettled(pending);
  if (told) console.info(JSON.stringify({ event: 'replan_slips_told', told }));
  return { open: items.length, moved: updates.length };
}
