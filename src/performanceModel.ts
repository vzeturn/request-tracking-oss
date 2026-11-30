// Delivery performance report (RT-0161): the metric catalogue, its rating bands and the report shape, shared by the
// API and the web page so the thresholds shown next to a figure are the ones that rated it.

export const RATINGS = ['elite', 'high', 'medium', 'low'] as const;
export type Rating = (typeof RATINGS)[number];
export const RATING_LABELS: Record<Rating, string> = { elite: 'Elite', high: 'High', medium: 'Medium', low: 'Low' };

export const METRIC_IDS = [
  'lead_time', 'cycle_time', 'throughput', 'wip_weeks', 'waiting_share',
  'delivery_frequency', 'approve_to_deliver', 'rework_rate', 'restore_time',
  'on_time_planned', 'on_time_desired', 'first_pass',
] as const;
export type MetricId = (typeof METRIC_IDS)[number];

/** hours: a duration in hours; per_week: a count per week; ratio: 0–1; weeks: weeks of work in hand. */
export type MetricUnit = 'hours' | 'per_week' | 'ratio' | 'weeks';

export interface MetricBand {
  label: string;
  group: 'flow' | 'dora' | 'quality';
  /** Which way is better: a lower duration, or a higher rate. */
  better: 'lower' | 'higher';
  unit: MetricUnit;
  /** Elite / High / Medium limits (inclusive); anything past Medium is Low. */
  elite: number; high: number; medium: number;
  /** Why these limits, in plain Vietnamese. */
  explain: string;
  /** How the figure is computed from the data. */
  method: string;
}

/**
 * The rating bands: DORA 2024 bands adapted to request work (a request is the unit, not a deployment; approval and
 * waiting on people are part of its life). One table, so the page, the summary and the tests read the same limits.
 */
export const METRIC_BANDS: Record<MetricId, MetricBand> = {
  lead_time: {
    label: 'Thời gian từ gửi đến hoàn tất', group: 'flow', better: 'lower', unit: 'hours', elite: 72, high: 168, medium: 720,
    explain: 'Elite ≤ 3 ngày, High ≤ 1 tuần, Medium ≤ 1 tháng: theo mốc "lead time" của DORA, cộng thêm thời gian duyệt và nghiệm thu.',
    method: 'Trung vị (và P85) của khoảng từ lúc gửi yêu cầu đến lần chuyển sang "Hoàn tất" cuối cùng, tính cho yêu cầu hoàn tất trong kỳ.',
  },
  cycle_time: {
    label: 'Thời gian xử lý', group: 'flow', better: 'lower', unit: 'hours', elite: 24, high: 72, medium: 336,
    explain: 'Elite ≤ 1 ngày, High ≤ 3 ngày, Medium ≤ 2 tuần: việc đã bắt tay làm nên đo chặt hơn thời gian tổng.',
    method: 'Trung vị (và P85) từ lần "Bắt đầu xử lý" đầu tiên đến lần bàn giao đầu tiên sau đó, tính cho yêu cầu bàn giao lần đầu trong kỳ.',
  },
  throughput: {
    label: 'Số yêu cầu hoàn tất mỗi tuần', group: 'flow', better: 'higher', unit: 'per_week', elite: 5, high: 2, medium: 0.5,
    explain: 'Elite ≥ 5/tuần (mỗi ngày làm việc một yêu cầu), High ≥ 2/tuần, Medium ≥ 1 yêu cầu mỗi 2 tuần.',
    method: 'Số yêu cầu chuyển sang "Hoàn tất" trong kỳ (mỗi yêu cầu tính một lần) chia cho số tuần của kỳ.',
  },
  wip_weeks: {
    label: 'Việc đang dở (tính theo tuần)', group: 'flow', better: 'lower', unit: 'weeks', elite: 1, high: 2, medium: 4,
    explain: 'Elite ≤ 1 tuần, High ≤ 2 tuần, Medium ≤ 4 tuần việc tồn: càng ít việc dở dang thì mỗi việc càng xong nhanh (định luật Little).',
    method: 'Số yêu cầu đang ở "Đã duyệt" hoặc "Đang xử lý" tại cuối kỳ chia cho số yêu cầu hoàn tất mỗi tuần; không có gì hoàn tất mà vẫn còn việc dở thì xếp Low.',
  },
  waiting_share: {
    label: 'Tỉ lệ thời gian chờ người', group: 'flow', better: 'lower', unit: 'ratio', elite: 0.1, high: 0.25, medium: 0.5,
    explain: 'Elite ≤ 10%, High ≤ 25%, Medium ≤ 50% thời gian xử lý nằm chờ chủ dự án hoặc bên yêu cầu.',
    method: 'Tổng giờ chờ chủ dự án và chờ bên yêu cầu (lấy từ lịch sử "chờ" trong dòng thời gian, đến khi trả lời, tiếp tục hoặc đổi trạng thái) chia cho tổng giờ các yêu cầu ở trạng thái "Đang xử lý" trong kỳ. Thời gian AI tự hẹn giờ không tính.',
  },
  delivery_frequency: {
    label: 'Tần suất bàn giao', group: 'dora', better: 'higher', unit: 'per_week', elite: 5, high: 1, medium: 0.25,
    explain: 'Theo "deployment frequency" của DORA: Elite ≥ mỗi ngày làm việc, High ≥ mỗi tuần, Medium ≥ mỗi tháng.',
    method: 'Số lần bàn giao trong kỳ (kể cả bàn giao lại sau khi làm lại) chia cho số tuần của kỳ.',
  },
  approve_to_deliver: {
    label: 'Từ duyệt đến bàn giao', group: 'dora', better: 'lower', unit: 'hours', elite: 24, high: 168, medium: 720,
    explain: 'Theo "lead time for changes" của DORA: Elite < 1 ngày, High ≤ 1 tuần, Medium ≤ 1 tháng.',
    method: 'Trung vị từ lúc chủ dự án duyệt (hoặc lúc tạo, với yêu cầu chủ dự án tự giao) đến lần bàn giao đầu tiên, tính cho yêu cầu bàn giao lần đầu trong kỳ.',
  },
  rework_rate: {
    label: 'Tỉ lệ phải làm lại', group: 'dora', better: 'lower', unit: 'ratio', elite: 0.05, high: 0.15, medium: 0.3,
    explain: 'Theo "change failure rate" của DORA: Elite ≤ 5%, High ≤ 15%, Medium ≤ 30%.',
    method: 'Trong các yêu cầu có bàn giao trong kỳ, tỉ lệ yêu cầu bị gửi lại "Chưa đạt, làm lại" hoặc mở lại sau một lần bàn giao (tính đến cuối kỳ).',
  },
  restore_time: {
    label: 'Thời gian khắc phục lỗi', group: 'dora', better: 'lower', unit: 'hours', elite: 4, high: 24, medium: 168,
    explain: 'Theo "time to restore" của DORA nhưng tính cả lúc chờ duyệt: Elite ≤ 4 giờ, High ≤ 1 ngày, Medium ≤ 1 tuần.',
    method: 'Trung vị từ lúc gửi đến lần bàn giao đầu tiên của các yêu cầu loại "Lỗi" bàn giao lần đầu trong kỳ.',
  },
  on_time_planned: {
    label: 'Đúng hẹn theo ngày dự kiến', group: 'quality', better: 'higher', unit: 'ratio', elite: 0.95, high: 0.85, medium: 0.7,
    explain: 'Elite ≥ 95%, High ≥ 85%, Medium ≥ 70% yêu cầu bàn giao không muộn hơn ngày đội đã hẹn.',
    method: 'Trong các yêu cầu có ngày dự kiến và bàn giao lần đầu trong kỳ, tỉ lệ bàn giao vào hoặc trước ngày đó (theo giờ Việt Nam).',
  },
  on_time_desired: {
    label: 'Đúng ngày mong muốn', group: 'quality', better: 'higher', unit: 'ratio', elite: 0.95, high: 0.85, medium: 0.7,
    explain: 'Cùng mốc với đúng hẹn, so với ngày bên yêu cầu mong muốn khi họ có ghi.',
    method: 'Trong các yêu cầu có ngày mong muốn và bàn giao lần đầu trong kỳ, tỉ lệ bàn giao vào hoặc trước ngày đó (theo giờ Việt Nam).',
  },
  first_pass: {
    label: 'Nghiệm thu ngay lần đầu', group: 'quality', better: 'higher', unit: 'ratio', elite: 0.95, high: 0.85, medium: 0.7,
    explain: 'Elite ≥ 95%, High ≥ 85%, Medium ≥ 70% yêu cầu hoàn tất không phải làm lại.',
    method: 'Hệ thống chưa ghi điểm hài lòng, nên dùng tỉ lệ này thay thế: trong các yêu cầu hoàn tất trong kỳ, tỉ lệ yêu cầu chưa từng bị gửi lại hoặc mở lại sau khi bàn giao.',
  },
};

/** Methods of the figures that are reported but not rated. */
export const UNRATED_METHODS = {
  wip_now: 'Số yêu cầu đang ở "Đã duyệt" hoặc "Đang xử lý" tại cuối kỳ (hoặc lúc này nếu kỳ kéo đến hôm nay).',
  waiting: 'Tổng giờ, số lần và trung vị mỗi lần chờ theo từng bên, cắt theo kỳ. Một lần chờ kết thúc khi bên được chờ trả lời, khi tiếp tục, khi chuyển sang chờ bên khác hoặc khi yêu cầu đổi trạng thái.',
  cost: 'Chỉ tính công đã ghi thật (nhân công và thiết kế trong nhật ký công việc), không dùng ước tính. Tính cho yêu cầu bàn giao lần đầu trong kỳ có ghi công; chi phí là toàn bộ công đã ghi của yêu cầu đó.',
  no_rating: 'Không đủ dữ liệu trong kỳ thì không xếp hạng.',
} as const;

/** The band a value falls in; null when there is nothing to rate. */
export function rateMetric(id: MetricId, value: number | null): Rating | null {
  if (value === null || !Number.isFinite(value)) return null;
  const band = METRIC_BANDS[id];
  const ok = (limit: number): boolean => (band.better === 'lower' ? value <= limit : value >= limit);
  if (ok(band.elite)) return 'elite';
  if (ok(band.high)) return 'high';
  if (ok(band.medium)) return 'medium';
  return 'low';
}

export interface MetricValue {
  value: number | null;
  /** 85th percentile, for durations. */
  p85?: number | null;
  /** How many requests (or events) the figure is based on. */
  n: number;
  rating: Rating | null;
}

export interface WaitSide { hours: number; count: number; median_hours: number | null }

export interface WeekPoint {
  /** Monday of the week (Vietnam time), YYYY-MM-DD. */
  week: string;
  deliveries: number;
  accepted: number;
  reworked: number;
  wip_end: number;
  median_cycle_hours: number | null;
  median_lead_hours: number | null;
}

export interface CostPerRequest {
  delivered: number;
  with_logs: number;
  total_vnd: number;
  avg_vnd: number | null;
  median_vnd: number | null;
  avg_hours: number | null;
}

export interface PerformanceReport {
  from: string;
  to: string;
  project: string | null;
  generated_at: string;
  weeks: number;
  counts: { created: number; delivered: number; accepted: number };
  metrics: Record<MetricId, MetricValue>;
  wip_now: number;
  /** scheduled = a real appointed time; session = held by a cloud session (claim note), not a delay (RT-1047). */
  waiting: { owner: WaitSide; partner: WaitSide; scheduled: WaitSide; session: WaitSide; hub: WaitSide };
  /** Null when the viewer may not see costs. */
  cost: CostPerRequest | null;
  series: WeekPoint[];
}
