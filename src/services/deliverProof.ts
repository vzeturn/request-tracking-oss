import { invalid, type Env } from '../env';
import { getSetting } from './settings';
import { OPEN_TASKS_REASON_EVENT, OPEN_TASKS_REASON_MIN, openTasks, openTasksProblem } from './openTasks';

/**
 * RT-1353 + RT-1354: the proof gate of a deliver. Setting `deliver_proof_gate`: "refuse" (default, reject the deliver),
 * "flag" (deliver goes through and an event `deliver_missing_proof` is logged) or "off".
 *  - A UI-visible change (type ui, or a feature/change/bug whose text speaks of a screen) carries a picture
 *    (attachment_ids or evidence files) or `no_screenshot_reason` (at least 10 characters).
 *  - Every deliver has at least one work log (log_work), except from a cloud pass: log_work is closed to it (cloud.ts DENIED),
 *    so its deliver records CLOUD_LABOR_EVENT instead and the hub keeps the session's effort (cloud_effort, 2026-11-28);
 *    a feature or bug has at least one task that is not cancelled;
 *    `no_tasks_reason` (at least 10 characters) waives the task.
 *  - RT-1525: no task of the request may still be open (todo or doing) unless `open_tasks_reason` (at least 10
 *    characters) says why; the refusal names each open task and how to close it (update_task).
 *  - With an estimate set, the delivery logs an `deliver_estimate_report` event: estimate against logged hours.
 */
export const PROOF_GATE_KEY = 'deliver_proof_gate';
/** The actor id of a cloud pass (mcp/cloud.ts CLOUD_AGENT). */
export const CLOUD_PASS_ACTOR_ID = 'agent:cloud';
export const CLOUD_LABOR_EVENT = 'deliver_labor_by_hub';
const REASON_MIN = 10;
const SCREEN_WORDS = /giao diện|màn hình|hộp thoại|\bUI\b|\bscreen|\bpage\b|\bbutton|\bdialog|\bnút\b/iu;
const TASK_TYPES = ['feature', 'bug'];

export type ProofGateMode = 'off' | 'flag' | 'refuse';
export interface ProofEvent { kind: string; detail: string }

export const proofMode = (value: string): ProofGateMode => {
  const v = value.trim().toLowerCase();
  return v === 'off' || v === 'flag' ? v : 'refuse';
};

export interface ProofInput {
  row: Record<string, unknown>; fileIds: string[]; noScreenshotReason: string; noTasksReason: string;
  /** RT-1525: why tasks are still open at hand-over; '' when none is given. */
  openTasksReason?: string;
  /** The deliver comes through a cloud pass, which cannot call log_work. */
  cloudPass?: boolean;
}

/** True when the request shows something on a screen, so its hand-over needs a picture. */
export function isUiVisible(row: Record<string, unknown>): boolean {
  const type = String(row.type ?? '');
  if (type === 'ui') return true;
  if (!['feature', 'change', 'bug'].includes(type)) return false;
  return SCREEN_WORDS.test([row.title, row.description, row.acceptance_criteria].map((v) => String(v ?? '')).join('\n'));
}

async function hasPicture(env: Env, requestId: number, fileIds: string[]): Promise<boolean> {
  const marks = fileIds.map(() => '?').join(',');
  const sql = `SELECT COUNT(*) AS n FROM attachments WHERE content_type LIKE 'image/%' AND (request_id = ?${fileIds.length ? ` OR id IN (${marks})` : ''})`;
  const hit = await env.DB.prepare(sql).bind(requestId, ...fileIds).first<{ n: number }>();
  return (hit?.n ?? 0) > 0;
}

/** Throws INVALID when the gate refuses; otherwise returns the events (flags, reports) to record with the delivery. */
export async function deliverProofGate(env: Env, id: number, input: ProofInput): Promise<ProofEvent[]> {
  const mode = proofMode(await getSetting(env, PROOF_GATE_KEY));
  const open = await openTasks(env, id);
  const openReason = (input.openTasksReason ?? '').trim();
  const reasonEvent: ProofEvent[] = open.length > 0 && openReason.length >= OPEN_TASKS_REASON_MIN
    ? [{ kind: OPEN_TASKS_REASON_EVENT, detail: openReason.slice(0, 500) }] : [];
  // The reason for open tasks is the owner's note on the acceptance check, so it is kept even with the gate off.
  if (mode === 'off') return reasonEvent;
  const events: ProofEvent[] = [...reasonEvent];
  const missing: Record<string, string> = {};
  const type = String(input.row.type ?? '');
  if (isUiVisible(input.row) && !(await hasPicture(env, id, input.fileIds))) {
    const reason = input.noScreenshotReason.trim();
    if (reason.length >= REASON_MIN) events.push({ kind: 'deliver_screenshot_na', detail: reason.slice(0, 500) });
    else missing.attachment_ids = 'Ảnh chụp màn hình (trước/sau) của thay đổi giao diện, hoặc no_screenshot_reason (ít nhất 10 ký tự) nếu không có gì để chụp.';
  }
  const logs = await env.DB.prepare('SELECT COUNT(*) AS n, COALESCE(SUM(hours), 0) AS hours FROM work_logs WHERE request_id = ?').bind(id).first<{ n: number; hours: number }>();
  if ((logs?.n ?? 0) === 0) {
    if (input.cloudPass) events.push({ kind: CLOUD_LABOR_EVENT, detail: 'Phiên cloud không ghi log_work (cloud pass không được gọi); hub ghi thời gian phiên (cloud_effort).' });
    else missing.log_work = 'Chưa có log_work: ghi công việc đã làm (giờ và chi phí) trước khi bàn giao.';
  }
  if (TASK_TYPES.includes(type)) {
    const tasks = await env.DB.prepare("SELECT COUNT(*) AS n FROM tasks WHERE request_id = ? AND status <> 'cancelled'").bind(id).first<{ n: number }>();
    const reason = input.noTasksReason.trim();
    if ((tasks?.n ?? 0) === 0) {
      if (reason.length >= REASON_MIN) events.push({ kind: 'deliver_no_tasks_reason', detail: reason.slice(0, 500) });
      else missing.add_task = 'Yêu cầu ' + type + ' cần ít nhất một nhiệm vụ (add_task), hoặc no_tasks_reason (ít nhất 10 ký tự).';
    }
  }
  if (open.length > 0 && reasonEvent.length === 0) missing.update_task = openTasksProblem(open);
  if (Object.keys(missing).length) {
    if (mode === 'refuse') throw invalid('Bàn giao thiếu bằng chứng: ' + Object.values(missing).join(' '), missing);
    events.push({ kind: 'deliver_missing_proof', detail: 'missing_proof: ' + Object.keys(missing).join(', ') });
  }
  const estimate = Number(input.row.estimate_hours);
  if (Number.isFinite(estimate) && estimate > 0) {
    const actual = Math.round((logs?.hours ?? 0) * 100) / 100;
    const delta = Math.round(((actual - estimate) / estimate) * 100);
    events.push({ kind: 'deliver_estimate_report', detail: `estimate ${estimate}h, logged ${actual}h (${delta >= 0 ? '+' : ''}${delta}%)` });
  }
  return events;
}
