import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { AccountBars, barLevel, hoursToFull, type BarAccount } from './AccountBars';

const NOW = Date.parse('2026-11-28T10:00:00Z');
const account: BarAccount = {
  account: '2', label: 'Test acct', plan: 'max', measure: { source: 'real' },
  five_hour: { pct: 62, resets_at: '2026-11-28T12:00:00Z', expired: false, level: 'ok' },
  seven_day: { pct: 20, resets_at: '2026-12-02T10:00:00Z', expired: false, level: 'ok' },
  burn: { five_per_hour: 20, week_per_hour: 0 },
};

describe('F5 usage panel (RT-1539)', () => {
  it('shows_5h_7d_bars_reset_time_and_projection', () => {
    const html = renderToStaticMarkup(createElement(AccountBars, { accounts: [account], now: NOW }));
    expect(html).toContain('Test acct');
    expect(html).toContain('width:62%');
    expect(html).toContain('width:20%');
    expect(html).toMatch(/5h/);
    expect(html).toMatch(/7d/);
    expect(html).toContain('data-testid="reset-5h"');
    expect(html).toContain('data-testid="reset-7d"');
    // 38 points left at 20 points/hour: full in about 1.9 h, before the 5h reset in 2 h.
    expect(html).toContain('data-testid="projection-5h"');
    expect(html).toContain('1.9');
    // No burn on the weekly window: no projection is claimed.
    expect(html).not.toContain('data-testid="projection-7d"');
  });

  it('colours levels at the statusline thresholds (50 / 80)', () => {
    expect(barLevel(49.9)).toBe('ok');
    expect(barLevel(50)).toBe('warning');
    expect(barLevel(79.9)).toBe('warning');
    expect(barLevel(80)).toBe('critical');
    const html = renderToStaticMarkup(createElement(AccountBars, { accounts: [account], now: NOW }));
    expect(html).toContain('ubar-warning');
    expect(html).toContain('ubar-ok');
  });

  it('projects only with a positive burn and is null once the window is full', () => {
    expect(hoursToFull(50, 10)).toBe(5);
    expect(hoursToFull(50, 0)).toBeNull();
    expect(hoursToFull(100, 10)).toBe(0);
    expect(hoursToFull(null, 10)).toBeNull();
  });

  it('says so when a window has no reading or has reset', () => {
    const html = renderToStaticMarkup(createElement(AccountBars, {
      accounts: [{ ...account, five_hour: null, seven_day: { pct: 90, resets_at: '2026-11-28T09:00:00Z', expired: true, level: 'ok' } }], now: NOW,
    }));
    expect(html).toContain('data-testid="nodata-5h"');
    expect(html).toContain('data-testid="expired-7d"');
  });
});
