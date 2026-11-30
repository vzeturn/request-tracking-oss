import { call } from './api';

/**
 * Goals (RT-0520, ADR 0100), /api/goals. Mirrors GoalView in src/services/goals.ts field for field; web/ imports src/
 * only through @shared, and src/shared.ts is guarded by the golden-set gate, so the type is kept here.
 */
export const GOAL_METRICS = [
  'open_incidents', 'open_bugs', 'active_alerts_7d', 'reopen_rate', 'mttr_hours', 'lead_time_hours', 'self_accept_rate',
  'ai_cost_per_done_vnd',
] as const;
export type GoalMetric = (typeof GOAL_METRICS)[number];
export type GoalStatus = 'open' | 'reached' | 'budget_exhausted' | 'expired' | 'closed';
export type GoalDirection = 'up' | 'down';
export type GoalApproval = 'owner' | 'policy';

/** Same labels and better directions as src/services/goalMetrics.ts. */
export const METRIC_OPTIONS: Record<GoalMetric, { label: string; better: GoalDirection; rate?: boolean }> = {
  open_incidents: { label: 'Sự cố đang mở', better: 'down' },
  open_bugs: { label: 'Lỗi đang mở', better: 'down' },
  active_alerts_7d: { label: 'Cảnh báo sản phẩm còn hoạt động (7 ngày)', better: 'down' },
  reopen_rate: { label: 'Tỉ lệ mở lại', better: 'down', rate: true },
  mttr_hours: { label: 'Thời gian khắc phục sự cố (giờ, trung bình)', better: 'down' },
  lead_time_hours: { label: 'Thời gian hoàn tất (giờ, trung vị)', better: 'down' },
  self_accept_rate: { label: 'Tỉ lệ tự nghiệm thu', better: 'up', rate: true },
  ai_cost_per_done_vnd: { label: 'Chi phí AI mỗi việc hoàn tất (₫)', better: 'down' },
};

export const STATUS_LABELS: Record<GoalStatus, string> = {
  open: 'Đang theo đuổi', reached: 'Đã đạt', budget_exhausted: 'Hết ngân sách AI', expired: 'Quá hạn', closed: 'Đã đóng',
};

export interface GoalSample { day: string; value: number | null }
export interface GoalChild { id: number; code: string; title: string; status: string; reason: string; created_at: string }
export interface GoalView {
  id: number; project_id: string; project_name: string; title: string; metric: GoalMetric; metric_label: string;
  direction: GoalDirection; baseline: number | null; target: number; deadline: string; budget_usd: number; spent_usd: number;
  approval: GoalApproval; status: GoalStatus; status_note: string; last_value: number | null; last_measured_on: string | null;
  last_planned_week: string; notified_at: string | null; notified_via: string; created_by: string; created_at: string;
  updated_at: string; closed_at: string | null; samples: GoalSample[]; children: GoalChild[]; open_children: number;
}
export interface GoalInput {
  project_id: string; title: string; metric: GoalMetric; direction: GoalDirection; target: number; deadline: string;
  budget_usd: number; approval: GoalApproval;
}
export type GoalPatch = Partial<Omit<GoalInput, 'project_id' | 'metric'>>;

export const goalsApi = {
  list: () => call<GoalView[]>('GET', '/goals'),
  create: (input: GoalInput) => call<GoalView>('POST', '/goals', input),
  update: (id: number, patch: GoalPatch) => call<GoalView>('PATCH', `/goals/${id}`, patch),
  close: (id: number) => call<GoalView>('POST', `/goals/${id}/close`, {}),
};
