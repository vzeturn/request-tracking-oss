import type { Actor, Env } from '../env';
import { requestCode } from '../shared';
import { eventStmt, type Ctx } from './context';
import { isOwnerMode } from './ownerMode';
import { act } from './workflow';

/**
 * RT-1598 (ADR 0167): the post-release watch behind an acceptance the hub made on the owner's device-line threshold
 * ("theo owner mode với bằng chứng hiện có + theo dõi sau phát hành"). Each acceptance-sweep round, until the watch date,
 * it looks for a sign that the accepted work is not right:
 *  - a post-release watch of the request that regressed or was rolled back (post_release_watch);
 *  - a partner comment after the acceptance that is more than a thank-you;
 *  - a newer request of the same project that names this request's code.
 * With auto-reopen on, the first sign reopens the request (a closed request reopens to the owner's queue; while owner
 * mode runs the hub approves it again at once, so the team picks it up). The watch ends at its date, or as soon as the
 * request is no longer accepted. State lives in events only: a start, then exactly one reopened or done event.
 */
export const WATCH_EVENT = 'self_accept_watch';
export const WATCH_REOPENED_EVENT = 'self_accept_watch_reopened';
export const WATCH_DONE_EVENT = 'self_accept_watch_done';
const ACTOR: Actor = { kind: 'owner', id: 'system:self-accept-watch', name: 'AI hub (theo dõi sau nghiệm thu)', source: 'web' };
const SCAN_LIMIT = 50;
const MAX_DAYS = 31;
const DAY_MS = 86_400_000;
const UNTIL = /đến (\d{4}-\d{2}-\d{2}T[\d:.]+Z)/;
const AUTO_REOPEN = 'tự mở lại khi có vấn đề';
/** A short partner note that only thanks or acknowledges: not a sign of a problem. */
const THANKS = /^\s*(cảm ơn|cám ơn|thanks?|thank you|ok|oke|okay|đã nhận|tốt|good|great)\b[^?]{0,40}$/i;

export interface WatchRun { checked: number; reopened: number; done: number; failed: number }
interface WatchRow { id: number; request_id: number; detail: string; created_at: string; status: string; project_id: string }

const clip = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max)}…` : text);

/** Logs the start of a watch; returns its end. */
export async function startProxyWatch(ctx: Ctx, requestId: number, days: number, autoReopen: boolean, lines: string, at: string): Promise<string> {
  const until = new Date(Date.parse(at) + days * DAY_MS).toISOString();
  const detail = `Theo dõi sau phát hành ${days} ngày đến ${until}${autoReopen ? `, ${AUTO_REOPEN}` : ''} (RT-1598): ${lines}`;
  await eventStmt(ctx, requestId, WATCH_EVENT, clip(detail, 1000), at).run();
  return until;
}

/** The first sign of a problem between the acceptance and `to`, or null. */
async function signalOf(env: Env, row: WatchRow, to: string): Promise<string | null> {
  const db = env.DB;
  const regressed = await db.prepare(
    `SELECT state FROM post_release_watch WHERE request_id = ? AND state IN ('regressed', 'rolled_back')
        AND COALESCE(NULLIF(decided_at, ''), NULLIF(last_checked_at, ''), started_at) >= ? LIMIT 1`,
  ).bind(row.request_id, row.created_at).first<{ state: string }>();
  if (regressed) return `theo dõi sau phát hành báo ${regressed.state === 'regressed' ? 'lỗi tăng (regressed)' : 'đã rollback'}`;
  const { results: comments } = await db.prepare(
    `SELECT body FROM comments WHERE request_id = ? AND author_kind = 'partner' AND internal = 0 AND created_at > ? AND created_at <= ?
      ORDER BY id LIMIT 5`,
  ).bind(row.request_id, row.created_at, to).all<{ body: string }>();
  const said = (comments ?? []).find((c) => !THANKS.test(c.body));
  if (said) return `bên gửi phản hồi sau nghiệm thu: "${clip(said.body.trim(), 200)}"`;
  const like = `%${requestCode(row.request_id)}%`;
  const later = await db.prepare(
    `SELECT id FROM requests WHERE project_id = ? AND id <> ? AND created_at > ? AND created_at <= ? AND (title LIKE ? OR description LIKE ?)
      ORDER BY id LIMIT 1`,
  ).bind(row.project_id, row.request_id, row.created_at, to, like, like).first<{ id: number }>();
  if (later) return `yêu cầu mới ${requestCode(later.id)} nhắc tới yêu cầu này`;
  return null;
}

async function close(ctx: Ctx, row: WatchRow, detail: string, at: string): Promise<void> {
  await eventStmt(ctx, row.request_id, WATCH_DONE_EVENT, clip(detail, 1000), at).run();
}

async function reopen(ctx: Ctx, row: WatchRow, signal: string, now: number, at: string): Promise<void> {
  const note = `Tự mở lại (AI hub theo dõi sau nghiệm thu, RT-1598): ${signal}. Lần nghiệm thu theo owner mode với bằng chứng hiện có cần xem lại.`;
  await act(ctx, row.request_id, 'reopen', { note: clip(note, 1900) });
  await eventStmt(ctx, row.request_id, WATCH_REOPENED_EVENT, clip(signal, 1000), at).run();
  if (!(await isOwnerMode(ctx.env, now))) return; // the owner approves it again in person
  try {
    await act(ctx, row.request_id, 'approve');
  } catch (error) {
    // Reopened but not re-approved: it waits in the owner's queue, which is still a safe place for it.
    console.warn(JSON.stringify({ event: 'self_accept_watch_approve_failed', request: requestCode(row.request_id), error: String(error) }));
  }
}

export async function runProxyWatch(env: Env, now: number = Date.now()): Promise<WatchRun> {
  const run: WatchRun = { checked: 0, reopened: 0, done: 0, failed: 0 };
  const { results } = await env.DB.prepare(
    `SELECT e.id, e.request_id, e.detail, e.created_at, r.status, r.project_id FROM events e JOIN requests r ON r.id = e.request_id
      WHERE e.kind = ? AND e.created_at >= ?
        AND NOT EXISTS (SELECT 1 FROM events x WHERE x.request_id = e.request_id AND x.kind IN (?, ?) AND x.id > e.id)
      ORDER BY e.id LIMIT ?`,
  ).bind(WATCH_EVENT, new Date(now - MAX_DAYS * DAY_MS).toISOString(), WATCH_REOPENED_EVENT, WATCH_DONE_EVENT, SCAN_LIMIT).all<WatchRow>();
  const pending: Promise<unknown>[] = [];
  const ctx: Ctx = { env, actor: ACTOR, defer: (work) => { pending.push(work); } };
  const at = new Date(now).toISOString();
  for (const row of results ?? []) {
    run.checked += 1;
    try {
      const until = UNTIL.exec(row.detail)?.[1] ?? '';
      if (row.status !== 'accepted' || Number.isNaN(Date.parse(until))) {
        await close(ctx, row, row.status !== 'accepted' ? 'Thôi theo dõi: yêu cầu không còn ở trạng thái đã nghiệm thu.' : 'Thôi theo dõi: không đọc được ngày kết thúc.', at);
        run.done += 1;
        continue;
      }
      const to = until < at ? until : at;
      const signal = row.detail.includes(AUTO_REOPEN) ? await signalOf(env, row, to) : null;
      if (signal) {
        await reopen(ctx, row, signal, now, at);
        run.reopened += 1;
        continue;
      }
      if (until <= at) {
        await close(ctx, row, 'Hết hạn theo dõi sau phát hành: không thấy dấu hiệu lỗi.', at);
        run.done += 1;
      }
    } catch (error) {
      run.failed += 1;
      console.error(JSON.stringify({ event: 'self_accept_watch_failed', request: requestCode(row.request_id), error: String(error) }));
    }
  }
  await Promise.allSettled(pending);
  if (run.checked > 0) console.info(JSON.stringify({ event: 'self_accept_watch', ...run }));
  return run;
}
