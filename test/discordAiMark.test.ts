import { describe, expect, it } from 'vitest';
import { markAi, vnTimes, withAiMark } from '../src/discord/api';

describe('markAi', () => {
  it('marks every standalone AI once', () => {
    expect(markAi('AI đang làm · AI (iMac) tiếp tục')).toBe('🤖 AI đang làm · 🤖 AI (iMac) tiếp tục');
  });
  it('does not mark twice or touch words containing AI', () => {
    expect(markAi('🤖 AI đã xong')).toBe('🤖 AI đã xong');
    expect(markAi('MAIL và ai đó')).toBe('MAIL và ai đó');
  });
  it('marks content and embed text, leaving other fields alone', () => {
    const out = withAiMark({ content: 'AI làm', embeds: [{ title: 'AI', description: 'x', color: 1 }], flags: 4 });
    expect(out).toEqual({ content: '🤖 AI làm', embeds: [{ title: '🤖 AI', description: 'x', color: 1 }], flags: 4 });
  });
});

describe('vnTimes (RT-0504)', () => {
  it('shows UTC instants in Vietnam time', () => {
    expect(vnTimes('hết hạn 2026-11-21T09:02:05.416Z, im từ 2026-11-21 07:02:07')).toBe('hết hạn 16:02 21/11/2026, im từ 14:02 21/11/2026');
    expect(vnTimes('đến 2026-11-21T20:30:00+00:00')).toBe('đến 03:30 22/11/2026');
  });
  it('leaves dates, local times and other numbers alone', () => {
    expect(vnTimes('ngày 2026-11-21, lúc 2026-11-21T09:00 (giờ địa phương), mã 12:30')).toBe('ngày 2026-11-21, lúc 2026-11-21T09:00 (giờ địa phương), mã 12:30');
  });
  it('converts times in embed fields and footers too', () => {
    const out = withAiMark({ embeds: [{ fields: [{ name: 'Hạn', value: '2026-11-21T00:00:00Z' }], footer: { text: 'cập nhật 2026-11-21T01:00:00Z' } }] });
    expect(out.embeds[0]).toEqual({ fields: [{ name: 'Hạn', value: '07:00 21/11/2026' }], footer: { text: 'cập nhật 08:00 21/11/2026' } });
  });
});
