import type { Actor, Env } from '../env';
import { STATUS_LABELS, requestCode } from '../shared';
import { eventStmt, type Ctx } from './context';
import { notify } from './notify';

/**
 * RT-0862: a request waiting on its requester (needs_info) or on the partner (in_progress, waiting_on 'partner') for
 * more than REMIND_AFTER_MS gets a scheduled reminder every REMIND_AFTER_MS (RT-1048: up to MAX_REMINDERS): a public comment on the request (the requester reads it there)
 * plus the usual notification. Counted per wait episode: an episode starts at the last "request info" (needs_info) or the
 * last "waiting" event (partner wait); reminder events at or after that start count the reminders of this episode.
 * Waits the AI could settle itself are not created by this sweep and are left to the existing rules.
 */
export const REMIND_AFTER_MS = 24 * 3_600_000;
/** RT-1048 (M4): reminders run on a schedule, one per REMIND_AFTER_MS, at most this many per wait episode. */
export const MAX_REMINDERS = 3;
export const REMINDER_EVENT = 'wait_reminder';
/** An agent-kind actor, so the needs_info sweep never takes the reminder for the requester's answer. */
const REMINDER: Actor = { kind: 'agent', id: 'system:wait-reminder', name: 'Hệ thống (nhắc phản hồi)', source: 'web' };

interface Candidate { id: number; title: string; status: string; waiting_note: string; waiting_options: string | null; since: string; reminded: number; last_reminded: string | null }

export interface WaitReminderRun { checked: number; reminded: number; failed: number }

const hoursText = (ms: number): string => `${Math.floor(ms / 3_600_000)} giờ`;

/** The reminder text for one waiting request; pure for tests. */
export function reminderText(row: Pick<Candidate, 'status' | 'waiting_note'> & { waiting_options?: string | null }, waitedMs: number): string {
  const what = row.status === 'needs_info'
    ? `Yêu cầu đang ở "${STATUS_LABELS.needs_info}" đã ${hoursText(waitedMs)}: nhờ bạn bổ sung thông tin rồi bấm "Gửi lại" để nhóm làm tiếp.`
    : `Nhóm đang chờ bạn đã ${hoursText(waitedMs)}${row.waiting_note ? `: ${row.waiting_note}` : ''}. Nhờ bạn trả lời ngay trên yêu cầu này.`;
  return `Nhắc phản hồi (tự động theo lịch): ${what}${oneTap(row.waiting_options)}`;
}

/** RT-1048 (M4): a wait that carries options is answered with one tap on a option, so the reminder lists them. */
export function oneTap(raw: string | null | undefined): string {
  let options: string[] = [];
  try { options = (JSON.parse(raw || '[]') as unknown[]).filter((o): o is string => typeof o === 'string' && o !== '').slice(0, 4); } catch { options = []; }
  if (options.length === 0) return '';
  return ` Trả lời một chạm: bấm một phương án trên yêu cầu — ${options.map((o, i) => `${i + 1}) ${o}`).join('; ')}.`;
}

/** True when this episode has used its reminders or the last one is younger than the interval; pure for tests. */
export function isReminderDone(row: Pick<Candidate, 'reminded' | 'last_reminded'>, now: number): boolean {
  if (row.reminded >= MAX_REMINDERS) return true;
  return row.reminded > 0 && row.last_reminded !== null && Date.parse(row.last_reminded) > now - REMIND_AFTER_MS;
}

/** One sweep: every wait on the requester/partner older than REMIND_AFTER_MS and not yet fully reminded this episode is reminded. */
export async function runWaitReminders(env: Env, now: number): Promise<WaitReminderRun> {
  const run: WaitReminderRun = { checked: 0, reminded: 0, failed: 0 };
  const cutoff = new Date(now - REMIND_AFTER_MS).toISOString();
  const { results } = await env.DB.prepare(
    `SELECT w.id, w.title, w.status, w.waiting_note, w.waiting_options, w.since,
            (SELECT COUNT(*) FROM events e WHERE e.request_id = w.id AND e.kind = ? AND e.created_at >= w.since) AS reminded,
            (SELECT MAX(e.created_at) FROM events e WHERE e.request_id = w.id AND e.kind = ? AND e.created_at >= w.since) AS last_reminded
       FROM (SELECT r.id, r.title, r.status, r.waiting_note, r.waiting_options,
                    COALESCE((SELECT MAX(e.created_at) FROM events e WHERE e.request_id = r.id
                               AND e.kind = CASE WHEN r.status = 'needs_info' THEN 'action:request_info' ELSE 'waiting' END), r.updated_at) AS since
               FROM requests r
              WHERE r.merged_into IS NULL
                AND (r.status = 'needs_info' OR (r.status = 'in_progress' AND r.waiting_on = 'partner'))) w
      WHERE w.since <= ?`,
  ).bind(REMINDER_EVENT, REMINDER_EVENT, cutoff).all<Candidate>();
  const pending: Promise<unknown>[] = [];
  const ctx: Ctx = { env, actor: REMINDER, defer: (work) => { pending.push(work); } };
  const at = new Date(now).toISOString();
  for (const row of results) {
    run.checked += 1;
    if (isReminderDone(row, now)) continue;
    try {
      const text = reminderText(row, now - Date.parse(row.since));
      await env.DB.batch([
        env.DB.prepare(
          `INSERT INTO comments (request_id, author, author_kind, body, internal, source, kind, created_at)
           VALUES (?, ?, ?, ?, 0, ?, 'comment', ?)`,
        ).bind(row.id, REMINDER.name, REMINDER.kind, text, REMINDER.source, at),
        eventStmt(ctx, row.id, REMINDER_EVENT, `Đã nhắc phản hồi sau ${hoursText(now - Date.parse(row.since))} chờ`, at),
      ]);
      notify(ctx, row.id, `Nhắc phản hồi ${requestCode(row.id)}: ${row.title}`.slice(0, 200), text, { level: 'milestone' });
      run.reminded += 1;
    } catch (error) {
      run.failed += 1;
      console.error(JSON.stringify({ event: 'wait_reminder_failed', request: row.id, error: String(error) }));
    }
  }
  await Promise.allSettled(pending);
  if (run.reminded || run.failed) console.info(JSON.stringify({ event: 'wait_reminders', ...run }));
  return run;
}
