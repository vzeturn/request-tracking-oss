import type { Env } from '../env';
import { requestCode } from '../shared';
import { currentCheck } from './acceptGate';
import { partnerWaived, sensitiveText } from './acceptWaiverStore';
import { openTasksBlock } from './openTasks';

/**
 * Why a delivered request still waits for acceptance (RT-1473, ADR 0156), read only. Each blocker says exactly what is
 * missing and whether the owner's waiver (waive_acceptance_line) may cover it: never law, money, customer data or owner_hold.
 */

export type BlockerKind =
  | 'owner_hold' | 'waiting_owner' | 'ai_check_missing' | 'ai_check_no_verdict' | 'gate_line' | 'partner_check' | 'stored_check_failing' | 'partner_replied' | 'open_tasks';
export interface Blocker { kind: BlockerKind; detail: string; line?: number; waivable: boolean }
export interface BlockerReport { request_id: string; title: string; project: string; delivered_at: string; blockers: Blocker[]; ready: boolean }

type Row = Record<string, unknown>;
const clip = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max)}…` : text);

export async function acceptanceBlockers(env: Env, row: Row): Promise<Blocker[]> {
  const id = row.id as number;
  const out: Blocker[] = [];
  if (Number(row.owner_hold ?? 0) === 1) out.push({ kind: 'owner_hold', detail: 'Yêu cầu đang owner_hold: chỉ chủ dự án nghiệm thu.', waivable: false });
  if (row.waiting_on === 'owner') out.push({ kind: 'waiting_owner', detail: 'Đang chờ chủ dự án trả lời.', waivable: false });
  const check = await currentCheck(env, id);
  if (check.state === 'none') out.push({ kind: 'ai_check_missing', detail: 'Chưa có kiểm AI cho lần bàn giao này.', waivable: false });
  else if (check.state === 'failed') out.push({ kind: 'ai_check_no_verdict', detail: `Kiểm AI #${check.id} không ra kết luận; chạy lại kiểm AI.`, waivable: false });
  for (const f of check.failing) {
    out.push({ kind: 'gate_line', line: f.line, detail: clip(`Dòng ${f.line} "${f.criterion}" chưa đạt: ${f.needed}`, 400), waivable: !sensitiveText(`${f.criterion} ${f.needed}`) });
  }
  const pc = String(row.partner_check ?? '').trim();
  if (pc && !(await partnerWaived(env, id))) out.push({ kind: 'partner_check', detail: clip(`Phần chỉ người ở tại chỗ/thiết bị thật kiểm được chưa ai xác nhận: ${pc}`, 400), waivable: !sensitiveText(pc) });
  const failing = await env.DB.prepare("SELECT COUNT(*) AS n FROM acceptance_checks WHERE request_id = ? AND state = 'active' AND last_status IN ('fail', 'error')").bind(id).first<{ n: number }>();
  if (Number(failing?.n ?? 0) > 0) out.push({ kind: 'stored_check_failing', detail: `${failing!.n} kiểm tra nghiệm thu đã lưu đang fail/error (run_acceptance_checks).`, waivable: false });
  const reply = await env.DB.prepare("SELECT 1 AS x FROM comments WHERE request_id = ? AND internal = 0 AND author_kind = 'partner' AND created_at > ? LIMIT 1").bind(id, row.delivered_at).first();
  if (reply) out.push({ kind: 'partner_replied', detail: 'Bên yêu cầu đã phản hồi sau bàn giao: người xem trước khi đóng.', waivable: false });
  // RT-1525: a task still open is closed by the team (update_task) or accepted by the owner in person, never waived.
  const tasks = await openTasksBlock(env, id);
  if (tasks) out.push({ kind: 'open_tasks', detail: clip(`${tasks} Đóng bằng update_task hoặc chủ dự án tự nghiệm thu.`, 400), waivable: false });
  return out;
}

export async function listAcceptanceBlockers(env: Env, input: { project?: string; limit?: number } = {}): Promise<BlockerReport[]> {
  const limit = Math.min(Math.max(input.limit ?? 50, 1), 200);
  const { results } = await env.DB.prepare(
    `SELECT r.* FROM requests r WHERE r.status = 'delivered' AND r.delivered_at IS NOT NULL${input.project ? ' AND r.project_id = ?' : ''} ORDER BY r.delivered_at LIMIT ?`,
  ).bind(...(input.project ? [input.project] : []), limit).all<Row>();
  const reports: BlockerReport[] = [];
  for (const row of results) {
    const blockers = await acceptanceBlockers(env, row);
    reports.push({ request_id: requestCode(row.id as number), title: String(row.title ?? ''), project: String(row.project_id), delivered_at: String(row.delivered_at), blockers, ready: blockers.length === 0 });
  }
  return reports;
}
