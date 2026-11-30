import { METRIC_BANDS, RATING_LABELS, type MetricId, type MetricUnit, type Rating } from '@shared';

const num = (v: number, digits = 1): string => v.toLocaleString('vi-VN', { maximumFractionDigits: digits });

/** A duration in hours, in the unit people read it in: hours under two days, days after. */
export function duration(hours: number | null | undefined): string {
  if (hours === null || hours === undefined) return '—';
  if (hours < 1) return `${Math.max(1, Math.round(hours * 60))} phút`;
  if (hours < 48) return `${num(hours)} giờ`;
  return `${num(hours / 24)} ngày`;
}

export function formatValue(unit: MetricUnit, value: number | null | undefined): string {
  if (value === null || value === undefined) return '—';
  switch (unit) {
    case 'hours': return duration(value);
    case 'ratio': return `${Math.round(value * 100)}%`;
    case 'per_week': return `${num(value)}/tuần`;
    case 'weeks': return `${num(value)} tuần`;
  }
}

export const metricValue = (id: MetricId, value: number | null | undefined): string => formatValue(METRIC_BANDS[id].unit, value);

/** The three limits of a metric, as "Elite ≤ 1 ngày · High ≤ 3 ngày · Medium ≤ 2 tuần". */
export function bandsText(id: MetricId): string {
  const b = METRIC_BANDS[id];
  const sign = b.better === 'lower' ? '≤' : '≥';
  return (['elite', 'high', 'medium'] as const).map((r) => `${RATING_LABELS[r]} ${sign} ${formatValue(b.unit, b[r])}`).join(' · ');
}

export const ratingText = (rating: Rating | null): string => (rating ? RATING_LABELS[rating] : 'Chưa đủ dữ liệu');

/** dd/mm/yyyy from YYYY-MM-DD, without time zone shifts. */
export const dateText = (date: string): string => `${date.slice(8, 10)}/${date.slice(5, 7)}/${date.slice(0, 4)}`;
