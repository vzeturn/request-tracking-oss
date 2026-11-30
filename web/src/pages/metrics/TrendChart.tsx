import type { WeekPoint } from '@shared';
import { dateText } from './format';
import { Bi } from '../../i18n/Bi';
import { both, t, type Key } from '../../i18n';

interface TrendChartProps {
  title: Key;
  points: WeekPoint[];
  value: (p: WeekPoint) => number | null;
  format: (v: number | null) => string;
}

const W = 600;
const H = 140;
const PAD_TOP = 16;
const PAD_BOTTOM = 22;

/** One series as weekly bars: the title names it, each bar carries its own tooltip, the weekly table is the text view. */
export function TrendChart({ title, points, value, format }: TrendChartProps) {
  const values = points.map(value);
  const max = Math.max(0, ...values.map((v) => v ?? 0));
  const slot = W / Math.max(1, points.length);
  const bar = Math.max(4, Math.min(28, slot - 6));
  const plot = H - PAD_TOP - PAD_BOTTOM;
  const labelEvery = Math.ceil(points.length / 8);
  return (
    <figure className="trend">
      <figcaption><Bi k={title} /><span className="hint"> · <Bi k="mx.peak" vars={{ v: format(max > 0 ? max : null) }} /></span></figcaption>
      <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label={both('mx.byWeek', { name: t(title) })}>
        <line x1="0" x2={W} y1={H - PAD_BOTTOM} y2={H - PAD_BOTTOM} className="trend-axis" />
        {points.map((p, i) => {
          const v = values[i];
          const h = max > 0 && v ? Math.max(2, (v / max) * plot) : 0;
          const x = i * slot + (slot - bar) / 2;
          return (
            <g key={p.week} className="trend-slot">
              <rect x={i * slot} y={0} width={slot} height={H} fill="transparent">
                <title>{`${t('mx.week')} ${dateText(p.week)}: ${format(v ?? null)}`}</title>
              </rect>
              {h > 0 && <rect className="trend-bar" x={x} y={H - PAD_BOTTOM - h} width={bar} height={h} rx={Math.min(4, bar / 2)} />}
              {i % labelEvery === 0 && (
                <text x={i * slot + slot / 2} y={H - 6} textAnchor="middle" className="trend-label">{dateText(p.week).slice(0, 5)}</text>
              )}
            </g>
          );
        })}
      </svg>
    </figure>
  );
}
