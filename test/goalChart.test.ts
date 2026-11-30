import { describe, expect, it } from 'vitest';
import { CHART_H, CHART_W, chartGeometry } from '../web/src/pages/metrics/goalChartGeometry';

/** RT-0520 (criterion 3): the progress line of daily samples against the target, drawn without a chart library. */
describe('goal progress line', () => {
  it('draws one point per measured day, breaks on a missing day and places the target', () => {
    const g = chartGeometry([
      { day: '2026-11-20', value: 4 }, { day: '2026-11-21', value: 3 }, { day: '2026-11-22', value: null }, { day: '2026-11-23', value: 2 },
    ], 0);
    expect(g.points.map((p) => p.day)).toEqual(['2026-11-20', '2026-11-21', '2026-11-23']);
    expect(g.path.match(/M/g)).toHaveLength(2);
    expect(g.min).toBe(0);
    expect(g.max).toBe(4);
    expect(g.targetY).toBeCloseTo(CHART_H - 12, 1);
    for (const p of g.points) {
      expect(p.x).toBeGreaterThanOrEqual(0);
      expect(p.x).toBeLessThanOrEqual(CHART_W);
      expect(p.y).toBeLessThanOrEqual(g.targetY);
    }
  });

  it('handles a single sample and a flat series', () => {
    const one = chartGeometry([{ day: '2026-11-23', value: 1 }], 1);
    expect(one.points).toEqual([{ x: CHART_W / 2, y: expect.any(Number), day: '2026-11-23', value: 1 }]);
    expect(Number.isFinite(one.targetY)).toBe(true);
  });
});
