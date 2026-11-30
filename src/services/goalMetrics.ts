import type { Env } from '../env';
import { TERMINAL_STATUSES } from '../shared';
import { ACCEPTOR, systemCtx } from './aiLoop';
import { activeAlertSql } from './alertLifecycle';
import { autonomyMetrics } from './autonomyMetrics';
import type { AutonomyMetrics } from './autonomyCalc';
import { DAY } from './performanceCalc';

/**
 * The metrics a goal may follow (RT-0520, ADR 0100). A whitelist: each one is computed by fixed code over the goal's
 * project only, never by SQL a person or the AI wrote. The incident definition is the one of RT-0505 (valueModel.ts
 * `isIncident`): a bug of high or urgent priority, or of critical or blocker severity.
 */
export const GOAL_METRICS = [
  'open_incidents', 'open_bugs', 'active_alerts_7d', 'reopen_rate', 'mttr_hours', 'lead_time_hours', 'self_accept_rate',
  'ai_cost_per_done_vnd',
] as const;
export type GoalMetric = (typeof GOAL_METRICS)[number];

export const METRIC_LABELS: Record<GoalMetric, string> = {
  open_incidents: 'Sự cố đang mở',
  open_bugs: 'Lỗi đang mở',
  active_alerts_7d: 'Cảnh báo sản phẩm còn hoạt động (7 ngày)',
  reopen_rate: 'Tỉ lệ mở lại',
  mttr_hours: 'Thời gian khắc phục sự cố (giờ, trung bình)',
  lead_time_hours: 'Thời gian hoàn tất (giờ, trung vị)',
  self_accept_rate: 'Tỉ lệ tự nghiệm thu',
  ai_cost_per_done_vnd: 'Chi phí AI mỗi việc hoàn tất (₫)',
};

/** The direction that means better, offered as the default when a goal is created. */
export const METRIC_BETTER: Record<GoalMetric, 'up' | 'down'> = {
  open_incidents: 'down', open_bugs: 'down', active_alerts_7d: 'down', reopen_rate: 'down', mttr_hours: 'down',
  lead_time_hours: 'down', self_accept_rate: 'up', ai_cost_per_done_vnd: 'down',
};

export const isGoalMetric = (value: unknown): value is GoalMetric => (GOAL_METRICS as readonly string[]).includes(value as string);

const TERMINAL_SQL = TERMINAL_STATUSES.map((s) => `'${s}'`).join(', ');
const INCIDENT_SQL = "type = 'bug' AND (priority IN ('high', 'urgent') OR severity IN ('critical', 'blocker'))";

const AUTONOMY: Partial<Record<GoalMetric, (m: AutonomyMetrics) => number | null>> = {
  reopen_rate: (m) => m.rework.rate,
  mttr_hours: (m) => m.mttr.mean_hours,
  lead_time_hours: (m) => m.lead_time.median_hours,
  self_accept_rate: (m) => m.self_accept.rate,
  ai_cost_per_done_vnd: (m) => m.ai_cost.per_completed_vnd,
};

/**
 * Today's value of `metric` for `projectId`, or null when there is nothing to measure yet (no closed request this week
 * or last). Counts are read straight from D1; rates and durations come from the autonomy board (autonomyMetrics),
 * the current ISO week, or the last full week while the current one has no figure yet.
 */
export async function measureMetric(env: Env, metric: GoalMetric, projectId: string, now: number): Promise<number | null> {
  const db = env.DB;
  if (metric === 'open_incidents' || metric === 'open_bugs') {
    const row = await db.prepare(
      `SELECT COUNT(*) AS n FROM requests WHERE project_id = ? AND status NOT IN (${TERMINAL_SQL})
         AND ${metric === 'open_incidents' ? INCIDENT_SQL : "type = 'bug'"}`,
    ).bind(projectId).first<{ n: number }>();
    return Number(row?.n ?? 0);
  }
  if (metric === 'active_alerts_7d') {
    // Rows closed by the quiet window or folded onto another row of the same cause are not active (RT-0728).
    const row = await db.prepare(`SELECT COUNT(*) AS n FROM alert_incidents WHERE project_id = ? AND last_at >= ? AND ${activeAlertSql()}`)
      .bind(projectId, new Date(now - 7 * DAY).toISOString()).first<{ n: number }>();
    return Number(row?.n ?? 0);
  }
  const pick = AUTONOMY[metric];
  if (!pick) return null;
  const board = await autonomyMetrics(systemCtx(env, ACCEPTOR), { project: projectId, weeks: 2, now });
  for (const week of board.weeks) {
    const value = pick(week.all);
    if (value !== null && Number.isFinite(value)) return value;
  }
  return null;
}

/** Whether `value` meets the target in the goal's direction. */
export const reached = (value: number | null, target: number, direction: 'up' | 'down'): boolean =>
  value !== null && (direction === 'down' ? value <= target : value >= target);
