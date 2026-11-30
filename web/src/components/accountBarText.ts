/**
 * Text of the owner's Claude account bar (RT-0601): the share of each usage window still left, and when the reading
 * was taken. Pure functions so the wording is unit-tested; the bar only renders what these return.
 */

export type Level = 'ok' | 'warning' | 'critical';
export interface LimitView { pct: number; resets_at: string | null; expired: boolean; level: Level }

const VN = 'Asia/Ho_Chi_Minh';
const time = new Intl.DateTimeFormat('vi-VN', { timeZone: VN, hour: '2-digit', minute: '2-digit' });
const dayMonth = new Intl.DateTimeFormat('vi-VN', { timeZone: VN, day: '2-digit', month: '2-digit' });

/** A time: the hour when it is within a day of now, else the day and month too. */
export function shortTime(iso: string, now = Date.now()): string {
  const at = new Date(iso);
  if (Math.abs(at.getTime() - now) < 86400_000) return time.format(at);
  // Built from parts: the day-month separator of vi-VN differs between ICU builds ("27/11" vs "27-11").
  const parts = dayMonth.formatToParts(at);
  const get = (type: 'day' | 'month'): string => parts.find((p) => p.type === type)?.value ?? '';
  return `${get('day')}/${get('month')} ${time.format(at)}`;
}

/** Share of the window still left, whole percent, never below 0 (usage can pass 100 % with extra usage). */
export const remainingPct = (usedPct: number): number => Math.max(0, Math.round(100 - usedPct));

/**
 * One window's part of the line: "5h còn 40% (reset 14:00)". A window that reset since the reading is said so, since
 * the stored share no longer holds. Over 100 % used also says how far over, so "còn 0%" is never mistaken for a gap.
 */
export function limitText(name: string, view: LimitView | null, now = Date.now()): string {
  if (!view) return `${name}: máy chưa gửi số`;
  if (view.expired) return `${name} đã reset, chờ số mới`;
  const over = view.pct > 100 ? ` (đã dùng ${Math.round(view.pct)}%)` : '';
  const reset = view.resets_at ? ` (reset ${shortTime(view.resets_at, now)})` : '';
  return `${name} còn ${remainingPct(view.pct)}%${over}${reset}`;
}

/** When the numbers were read, or a plain statement that there are none: never a blank or a 0. */
export function readingText(readingAt: string | null, stale: boolean, now = Date.now()): { text: string; level: Level } {
  if (!readingAt) return { text: 'chưa nhận số liệu từ máy', level: 'warning' };
  const at = shortTime(readingAt, now);
  return stale ? { text: `số cũ, cập nhật ${at}`, level: 'warning' } : { text: `cập nhật ${at}`, level: 'ok' };
}

/**
 * A token count in at most three digits and one letter (owner 2026-11-22): 150B, 54,4B, 9,87M. Vietnamese decimal comma.
 * Units K, M, B (billion), T (trillion); under 1000 it is the plain number.
 */
export function compactTokens(value: number): string {
  const units = ['', 'K', 'M', 'B', 'T'];
  let v = Math.max(0, value);
  let i = 0;
  while (v >= 999.5 && i < units.length - 1) { v /= 1000; i += 1; }
  const digits = v >= 99.95 || i === 0 ? 0 : v >= 9.995 ? 1 : 2;
  return `${v.toFixed(digits).replace('.', ',')}${units[i]}`;
}
