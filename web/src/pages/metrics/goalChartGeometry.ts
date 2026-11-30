import type { GoalSample } from '../../goals-api';

/** Geometry of a goal's progress line (RT-0520): daily samples against the target, no chart library. Pure. */

export const CHART_W = 600;
export const CHART_H = 120;
const PAD = 12;

export interface ChartGeometry {
  /** SVG path of the measured values; a missing day breaks the line. */
  path: string;
  points: { x: number; y: number; day: string; value: number }[];
  /** y of the target line. */
  targetY: number;
  min: number;
  max: number;
}

export function chartGeometry(samples: GoalSample[], target: number): ChartGeometry {
  const values = samples.map((s) => s.value).filter((v): v is number => v !== null && Number.isFinite(v));
  const min = Math.min(target, ...values);
  const max = Math.max(target, ...values);
  const span = max - min || 1;
  const step = samples.length > 1 ? (CHART_W - 2 * PAD) / (samples.length - 1) : 0;
  const y = (v: number): number => Math.round((CHART_H - PAD - ((v - min) / span) * (CHART_H - 2 * PAD)) * 10) / 10;
  const x = (i: number): number => Math.round((samples.length > 1 ? PAD + i * step : CHART_W / 2) * 10) / 10;
  const points: ChartGeometry['points'] = [];
  let path = '';
  let pen = false;
  samples.forEach((s, i) => {
    if (s.value === null || !Number.isFinite(s.value)) { pen = false; return; }
    const point = { x: x(i), y: y(s.value), day: s.day, value: s.value };
    points.push(point);
    path += `${pen ? 'L' : 'M'}${point.x} ${point.y} `;
    pen = true;
  });
  return { path: path.trim(), points, targetY: y(target), min, max };
}
