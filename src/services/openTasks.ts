import type { Env } from '../env';
import { getSetting } from './settings';

/**
 * RT-1525 (ADR 0162): a request is not handed over or closed while a task of it is still open (todo or doing).
 *  - deliver is refused while a task is open unless `open_tasks_reason` (at least 10 characters) says why; the reason is
 *    logged as an `deliver_open_tasks_reason` event and shown with the acceptance check (deliverProof.ts);
 *  - a delivery with open tasks never closes by itself: deliver and confirm_delivery keep it in delivered, and no system
 *    or AI actor accepts it (AI pass, time rule, evidence rule, acceptance sweep, hub self-accept). The owner in person
 *    still may, after reading the line "all tasks done" on the acceptance check.
 * Setting `open_tasks_gate`: "off" lets the system close with open tasks (anything else holds). The deliver side follows
 * `deliver_proof_gate` like the other proofs.
 */
export const OPEN_TASKS_GATE_KEY = 'open_tasks_gate';
export const OPEN_TASKS_REASON_EVENT = 'deliver_open_tasks_reason';
export const OPEN_TASKS_HOLD_EVENT = 'open_tasks_hold';
export const OPEN_TASKS_REASON_MIN = 10;
const OPEN_STATUSES = ['todo', 'doing'] as const;
const STATUS_TEXT: Record<string, string> = { todo: 'chưa làm', doing: 'đang làm' };
const LIST_MAX = 10;

export interface OpenTask { id: number; title: string; status: string }

const clip = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max)}…` : text);

/** The tasks of the request that are neither done nor cancelled, oldest first. */
export async function openTasks(env: Env, requestId: number): Promise<OpenTask[]> {
  const { results } = await env.DB.prepare(
    `SELECT id, title, status FROM tasks WHERE request_id = ? AND status IN (${OPEN_STATUSES.map(() => '?').join(', ')}) ORDER BY id`,
  ).bind(requestId, ...OPEN_STATUSES).all<OpenTask>();
  return results;
}

/** "#12 "title" (đang làm); …" — at most LIST_MAX tasks named, the rest counted. */
export function listOpen(tasks: OpenTask[]): string {
  const named = tasks.slice(0, LIST_MAX).map((t) => `#${t.id} "${clip(t.title, 80)}" (${STATUS_TEXT[t.status] ?? t.status})`);
  const more = tasks.length > LIST_MAX ? [`và ${tasks.length - LIST_MAX} nhiệm vụ khác`] : [];
  return [...named, ...more].join('; ');
}

/** The deliver refusal: which tasks are open and exactly how to close them. */
export function openTasksProblem(tasks: OpenTask[]): string {
  return clip(
    `Còn ${tasks.length} nhiệm vụ chưa xong: ${listOpen(tasks)}. ` +
    'Đóng từng nhiệm vụ bằng update_task { task_id, status: "done" } khi đã làm xong, hoặc status: "cancelled" kèm note lý do khi không làm nữa; ' +
    `hoặc bàn giao kèm open_tasks_reason (ít nhất ${OPEN_TASKS_REASON_MIN} ký tự) nói vì sao còn mở — chủ dự án sẽ thấy lý do này khi nghiệm thu.`,
    1500,
  );
}

/** True unless the setting switches the hold off. */
export async function openTasksHold(env: Env): Promise<boolean> {
  return (await getSetting(env, OPEN_TASKS_GATE_KEY)).trim().toLowerCase() !== 'off';
}

/** Why the system must not close this request: the open tasks named, '' when none are open or the hold is off. */
export async function openTasksBlock(env: Env, requestId: number): Promise<string> {
  if (!(await openTasksHold(env))) return '';
  const open = await openTasks(env, requestId);
  return open.length ? `Còn ${open.length} nhiệm vụ chưa xong: ${listOpen(open)}.` : '';
}

/** A system or AI actor (auto-accept, sweep, self-accept, AI acceptor), as opposed to a person. */
export const isSystemActor = (actorId: string): boolean => actorId.startsWith('system:') || actorId.startsWith('ai:');

/**
 * The deterministic line of the acceptance check (not judged by the AI): all tasks done, or which are still open with the
 * reason the delivery gave for handing over anyway.
 */
export async function tasksLine(env: Env, requestId: number): Promise<string> {
  const counts = await env.DB.prepare(
    "SELECT COUNT(*) AS total, COALESCE(SUM(CASE WHEN status = 'done' THEN 1 ELSE 0 END), 0) AS done FROM tasks WHERE request_id = ? AND status <> 'cancelled'",
  ).bind(requestId).first<{ total: number; done: number }>();
  const total = Number(counts?.total ?? 0);
  const done = Number(counts?.done ?? 0);
  const head = '**Nhiệm vụ (kiểm tra cố định, không qua AI):**';
  if (total === 0) return `${head} không có nhiệm vụ nào đang mở (yêu cầu không chia nhiệm vụ).`;
  const open = await openTasks(env, requestId);
  if (open.length === 0) return `${head} ✅ tất cả nhiệm vụ đã xong (${done}/${total}).`;
  const reason = await env.DB.prepare(
    `SELECT e.detail FROM events e JOIN requests r ON r.id = e.request_id
      WHERE e.request_id = ? AND e.kind = ? AND e.created_at >= COALESCE(r.delivered_at, '') ORDER BY e.id DESC LIMIT 1`,
  ).bind(requestId, OPEN_TASKS_REASON_EVENT).first<{ detail: string }>();
  return `${head} ❌ còn ${open.length} nhiệm vụ chưa xong (${done}/${total} xong): ${listOpen(open)}.` +
    (reason ? `\nLý do bàn giao khi còn nhiệm vụ mở (người bàn giao ghi): ${clip(reason.detail, 500)}` : '') +
    '\nHệ thống không tự nghiệm thu khi còn nhiệm vụ mở; chủ dự án xem rồi tự quyết.';
}
