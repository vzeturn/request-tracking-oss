import { describe, expect, it } from 'vitest';
import { DEFAULT_CAPS, estimateFrom, pickReading, spentIn } from '../src/services/usageEstimate';

const H = 3600_000;
const NOW = Date.parse('2026-11-22T12:00:00Z');
const slot = (iso: string, usd: number) => ({ start: Date.parse(iso), usd });

describe('usage estimate', () => {
  it('prorates a slot by its overlap with the window', () => {
    // slot 08-16 UTC, now 12:00: the last 5h (07-12) overlaps it for 4h = half of its cost
    expect(spentIn([slot('2026-11-22T08:00:00Z', 160)], 5 * H, NOW)).toBeCloseTo(80);
  });
  it('gives null without data and a labelled estimate with data', () => {
    expect(estimateFrom([], DEFAULT_CAPS.max, NOW)).toBeNull();
    const e = estimateFrom([slot('2026-11-22T08:00:00Z', 160)], DEFAULT_CAPS.max, NOW)!;
    expect(e.source).toBe('estimate');
    expect(e.five_hour_pct).toBe(50);
    expect(e.confidence).toBe('medium');
  });
  it('a fresh real reading beats the estimate; a stale one does not', () => {
    const e = estimateFrom([slot('2026-11-22T08:00:00Z', 160)], DEFAULT_CAPS.max, NOW)!;
    const real = (at: string) => ({ five_hour_pct: 10, five_hour_resets_at: null, seven_day_pct: 5, seven_day_resets_at: null, reading_at: at });
    expect(pickReading(real('2026-11-22T10:00:00Z'), e, NOW).source).toBe('real');
    expect(pickReading(real('2026-11-21T10:00:00Z'), e, NOW).source).toBe('estimate');
    expect(pickReading(null, null, NOW).source).toBe('none');
  });
});
