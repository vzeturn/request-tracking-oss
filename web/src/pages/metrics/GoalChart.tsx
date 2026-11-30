import type { GoalSample } from '../../goals-api';
import { CHART_H, CHART_W, chartGeometry } from './goalChartGeometry';
import { Bi } from '../../i18n/Bi';
import { both, t, type Key } from '../../i18n';

const fmt = (v: number): string => v.toLocaleString('vi-VN', { maximumFractionDigits: 2 });

/** The daily samples of a goal as a line against its target (dashed), with a tooltip on each day. */
export function GoalChart({ samples, target, label }: { samples: GoalSample[]; target: number; label: Key }) {
  if (samples.length === 0) return <p className="hint"><Bi k="goal.noSamples" /></p>;
  const g = chartGeometry(samples, target);
  return (
    <figure className="trend goal-chart">
      <figcaption><Bi k={label} /><span className="hint"> · <Bi k="goal.chartSub" vars={{ n: samples.length, target: fmt(target) }} /></span></figcaption>
      <svg viewBox={`0 0 ${CHART_W} ${CHART_H}`} role="img" aria-label={both('goal.chartAria', { name: t(label), n: samples.length, target: fmt(target) })}>
        <line x1="0" x2={CHART_W} y1={g.targetY} y2={g.targetY} className="goal-target" />
        {g.path && <path d={g.path} className="goal-line" />}
        {g.points.map((p) => (
          <circle key={p.day} cx={p.x} cy={p.y} r={3} className="goal-dot"><title>{`${p.day}: ${fmt(p.value)}`}</title></circle>
        ))}
      </svg>
    </figure>
  );
}
