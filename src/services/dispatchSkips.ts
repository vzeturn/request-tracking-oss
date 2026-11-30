import type { Env } from '../env';
import { capFullNote } from './capFullReason';
import { cloudOffNote } from './noIntake';
import { getSetting, setSetting } from './settings';

/**
 * RT-1122: why a scheduled request that fell due was not handed out. The standby dispatcher records, every round, a short
 * reason code for each overdue request it did not grant (`dispatch_skips`), with the number of rounds in a row and the
 * time of the round; the health job reads it into the "due and untaken" finding. Recording never changes who gets work.
 */
export const LAST_ROUND_KEY = 'dispatch_last_round';
/**
 * The code used while nothing but a free session is missing; after the round, the exact constraint (RT-1648,
 * dispatchBlock) or the round's own reason (no_room, ...) replaces it, so it stays only when every eligible seat is taken.
 */
export const WAITING_CODE = 'no_free_session';

export const SKIP_LABELS: Readonly<Record<string, string>> = {
  held_by_machine: 'một máy đang giữ yêu cầu',
  held_by_cloud: 'một phiên cloud đang giữ yêu cầu',
  project_inactive: 'dự án không hoạt động',
  no_github: 'dự án chưa có repo GitHub',
  requires_imac: 'cần iMac',
  wake_backoff: 'đang nghỉ do nhiều lần nhả không tiến triển',
  [WAITING_CODE]: 'không có phiên cloud rảnh',
  no_room: 'hết chỗ cho phiên cloud',
  cap_full: 'tài khoản đã đủ số phiên trong khi hàng chờ còn việc',
  below_threshold: 'hàng chờ chưa đủ ngưỡng đánh thức',
  no_slots: 'các dự án của việc chờ đã đủ phiên',
  fires_spent: 'tài khoản đã hết lượt đánh thức trong giờ',
  no_work_precheck: 'kiểm tra trước khi đánh thức không thấy việc',
  no_work: 'vòng xét không thấy việc để giao',
  gap: 'vòng trước chạy quá gần, chưa xét',
  all_accounts_cooling: 'mọi tài khoản đang nghỉ',
  fallback_runtime: 'runtime dự phòng đang chạy',
  fire_failed: 'lỗi khi giao việc',
  cloud_off: 'cloud đang tắt nhận việc (RT-1312)',
  // RT-1648: the exact constraint of a round that looked at the accounts (dispatchBlock.blockingConstraint).
  woken: 'vòng này vừa đánh thức phiên cho việc này',
  not_in_queue: 'không nằm trong hàng chờ đánh thức (bị giữ, đang nghỉ hoặc chưa đủ điều kiện)',
  no_lane_account: 'không tài khoản sẵn sàng nào nhận dự án này (các tài khoản khác bị loại)',
  queued_behind: 'vòng này đánh thức phiên cho việc xếp trước',
  probe_done: 'runtime đang thử lại, mỗi vòng chỉ một phiên',
  no_ready_account: 'không tài khoản nào được cấu hình để đánh thức',
};

export interface OverdueSkip { id: number; reason: string }
/** `note` (RT-1329): for cloud_off, where the flag came from and whether a watcher is alive; for cap_full (RT-1547), the counted sessions and the cap. */
export interface SkipInfo { reason: string; streak: number; last_at: string; note?: string }

/** Notes the round (time) and each overdue request's reason; a request no longer overdue loses its row. */
export async function recordSkips(env: Env, items: readonly OverdueSkip[], now: number): Promise<void> {
  const at = new Date(now).toISOString();
  await setSetting(env, LAST_ROUND_KEY, at, at);
  const keep = items.map((item) => item.id);
  const stale = await env.DB.prepare('SELECT request_id FROM dispatch_skips').all<{ request_id: number }>();
  const statements = [
    ...stale.results.filter((row) => !keep.includes(row.request_id))
      .map((row) => env.DB.prepare('DELETE FROM dispatch_skips WHERE request_id = ?').bind(row.request_id)),
    ...items.map((item) => env.DB.prepare(
      `INSERT INTO dispatch_skips (request_id, reason, streak, first_at, last_at) VALUES (?1, ?2, 1, ?3, ?3)
       ON CONFLICT(request_id) DO UPDATE SET reason = excluded.reason, streak = dispatch_skips.streak + 1, last_at = excluded.last_at`,
    ).bind(item.id, item.reason, at)),
  ];
  if (statements.length > 0) await env.DB.batch(statements);
}

/** After the round ran: the reason it gave for waking nobody replaces the generic "no free session" of this round's rows. */
export async function refineSkips(env: Env, now: number, roundReason: string): Promise<void> {
  if (!roundReason) return;
  await env.DB.prepare('UPDATE dispatch_skips SET reason = ?1 WHERE reason = ?2 AND last_at = ?3')
    .bind(roundReason, WAITING_CODE, new Date(now).toISOString()).run();
}

export async function loadSkips(env: Env, now = Date.now()): Promise<{ lastRound: string; skips: Map<number, SkipInfo> }> {
  const { results } = await env.DB.prepare('SELECT request_id, reason, streak, last_at FROM dispatch_skips')
    .all<{ request_id: number; reason: string; streak: number; last_at: string }>();
  const notes: Record<string, string> = {
    cloud_off: results.some((row) => row.reason === 'cloud_off') ? await cloudOffNote(env, now) : '',
    cap_full: results.some((row) => row.reason === 'cap_full') ? await capFullNote(env) : '',
  };
  return {
    lastRound: await getSetting(env, LAST_ROUND_KEY),
    skips: new Map(results.map((row) => {
      const note = notes[row.reason] ?? '';
      return [row.request_id, { reason: row.reason, streak: row.streak, last_at: row.last_at, ...(note ? { note } : {}) }];
    })),
  };
}

/** The finding's sentence: the latest reason, rounds in a row, and the last round; or that no round looked at it. */
export function skipDetail(skip: SkipInfo | undefined, lastRound: string): string {
  const round = lastRound || 'chưa có lượt nào';
  if (!skip) return `Dispatcher chưa xét yêu cầu này (lượt dispatcher chạy cuối: ${round}).`;
  const label = skip.reason === 'cloud_off' && skip.note ? `cloud đang tắt nhận việc; ${skip.note}`
    : skip.reason === 'cap_full' && skip.note ? `${SKIP_LABELS.cap_full}; ${skip.note}` : SKIP_LABELS[skip.reason];
  return `Lý do dispatcher bỏ qua gần nhất: ${skip.reason}${label ? ` (${label})` : ''}, ${skip.streak} lượt liên tiếp, lượt xét cuối ${skip.last_at}; lượt dispatcher chạy cuối: ${round}.`;
}
