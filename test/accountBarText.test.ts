import { describe, expect, it } from 'vitest';
import { compactTokens, limitText, readingText, remainingPct, shortTime } from '../web/src/components/accountBarText';

// 2026-11-21 10:00 Vietnam time.
const NOW = Date.parse('2026-11-21T03:00:00Z');

describe('account bar text (RT-0601)', () => {
  it('shows the share left, not the share used', () => {
    expect(remainingPct(60)).toBe(40);
    expect(remainingPct(0)).toBe(100);
    expect(remainingPct(112)).toBe(0);
    expect(limitText('5h', { pct: 60, resets_at: '2026-11-21T07:00:00Z', expired: false, level: 'ok' }, NOW)).toBe('5h còn 40% (reset 14:00)');
    expect(limitText('tuần', { pct: 28.4, resets_at: null, expired: false, level: 'ok' }, NOW)).toBe('tuần còn 72%');
  });

  it('says how far over when usage passed 100 %', () => {
    expect(limitText('tuần', { pct: 112, resets_at: null, expired: false, level: 'critical' }, NOW)).toBe('tuần còn 0% (đã dùng 112%)');
  });

  it('never shows a blank or a 0 when there is no number', () => {
    expect(limitText('5h', null, NOW)).toBe('5h: máy chưa gửi số');
    expect(limitText('5h', { pct: 90, resets_at: '2026-11-21T02:00:00Z', expired: true, level: 'ok' }, NOW)).toBe('5h đã reset, chờ số mới');
    expect(readingText(null, false, NOW)).toEqual({ text: 'chưa nhận số liệu từ máy', level: 'warning' });
  });

  it('shows when the reading was taken, and flags an old one', () => {
    expect(readingText('2026-11-21T02:55:00Z', false, NOW)).toEqual({ text: 'cập nhật 09:55', level: 'ok' });
    expect(readingText('2026-11-19T02:55:00Z', true, NOW)).toEqual({ text: 'số cũ, cập nhật 19/11 09:55', level: 'warning' });
  });

  it('adds the day only when the time is a day or more away', () => {
    expect(shortTime('2026-11-27T01:00:00Z', NOW)).toBe('27/11 08:00');
  });
});

describe('compactTokens', () => {
  it('keeps at most three digits and one letter', () => {
    expect(compactTokens(150_000_000_000)).toBe('150B');
    expect(compactTokens(54_400_000_000)).toBe('54,4B');
    expect(compactTokens(9_870_000)).toBe('9,87M');
    expect(compactTokens(999_600)).toBe('1,00M');
    expect(compactTokens(742)).toBe('742');
    expect(compactTokens(0)).toBe('0');
  });
});
