import type { Env } from '../env';
import { requestCode } from '../shared';
import { loadSkips } from './dispatchSkips';
import { getSetting, setSetting } from './settings';
import type { Send } from './fleet';

/**
 * RT-1329: a due request the dispatcher skipped round after round is escalated to a person once, not repeated forever.
 * Setting `dispatch_skip_alert_rounds` = consecutive rounds before the alert (default 30). The ids already alerted are
 * kept in `dispatch_skip_alerted` and forgotten when the request leaves the skip table or falls under the threshold.
 */
export const SETTING_SKIP_ROUNDS = 'dispatch_skip_alert_rounds';
export const SKIP_ROUNDS_DEFAULT = 30;
const ALERTED = 'dispatch_skip_alerted';

export async function skipAlertRounds(env: Env): Promise<number> {
  const n = Number((await getSetting(env, SETTING_SKIP_ROUNDS)).trim());
  return Number.isInteger(n) && n > 0 && n <= 10_000 ? n : SKIP_ROUNDS_DEFAULT;
}

/** Cron job: one high alert listing the requests newly past the threshold. Returns their ids. */
export async function checkSkipStreaks(env: Env, now: number, send: Send): Promise<number[]> {
  const threshold = await skipAlertRounds(env);
  const { skips } = await loadSkips(env, now);
  const over = [...skips].filter(([, skip]) => skip.streak >= threshold);
  let known: number[] = [];
  try {
    known = JSON.parse((await getSetting(env, ALERTED)) || '[]') as number[];
  } catch (error) {
    console.warn(JSON.stringify({ event: 'dispatch_skip_alerted_unreadable', error: String(error).slice(0, 120) }));
  }
  const fresh = over.filter(([id]) => !known.includes(id));
  const at = new Date(now).toISOString();
  const next = JSON.stringify(over.map(([id]) => id).sort((a, b) => a - b));
  if (next !== JSON.stringify([...known].sort((a, b) => a - b))) await setSetting(env, ALERTED, next, at);
  if (fresh.length === 0) return [];
  const lines = fresh.map(([id, skip]) => `${requestCode(id)}: ${skip.reason}, ${skip.streak} lượt liên tiếp${skip.note ? ` (${skip.note})` : ''}`);
  await send(
    `🚨 **Yêu cầu đến hạn bị dispatcher bỏ qua quá ${threshold} lượt liên tiếp.** ${lines.join('; ')}. Cần người xem: bật lại cloud, mở watcher iMac, hoặc giao tay.`, true,
  );
  return fresh.map(([id]) => id);
}
