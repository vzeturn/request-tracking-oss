import type { Env } from '../env';
import {
  PRIORITY_LABELS, REJECT_GROUND_LABELS, TRIAGE_TIER_LABELS, type Priority, type TriageVerdict,
} from '../shared';
import { APPROVER, sensitiveWord, type AutoDecision } from './autoApprove';
import { policyFor } from './approvalPolicy';
import { eventStmt, type Ctx } from './context';
import { act } from './workflow';

type Row = Record<string, unknown>;

/**
 * The hub's AI decides on its own within guard rails (RT-0234, ADR 0041), following service-management practice
 * (ISO/IEC 20000-1, ITIL 4), complaints handling (ISO 10002) and AI governance (ISO/IEC 42001): every decision carries
 * its reason, its ground, the scope and what the requester does next; the requester can always ask the owner to look
 * again, and once they do the AI never decides that request again.
 */

/** The disclosure every AI decision ends with (ISO/IEC 42001 transparency, ISO 10002 right to appeal). */
export const AI_DISCLOSURE =
  'Quyết định này do trợ lý AI của Request Tracking đưa ra thay chủ dự án và được ghi lại đầy đủ. Nếu chưa đồng ý, bạn có thể bấm "Đề nghị chủ dự án xem lại" (khi bị từ chối) hoặc nhắn trên yêu cầu; chủ dự án sẽ tự xem và quyết định.';

/** Notes stay well inside the e-mail body the requester reads (1500 characters). */
const NOTE_MAX = 1450;
const clip = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max - 1)}…` : text);
const lineAfter = (note: string, label: RegExp): string => note.match(label)?.[1]?.trim() ?? '';

/** The "Cách làm tuân thủ: …" line of a compliance note; empty when the reading named none. */
export const compliantPath = (note: string): string => lineAfter(note, /cách làm tuân thủ\s*:\s*(.+)/iu);
/** The "Loại khỏi phạm vi: …" line of a compliance note; empty when nothing is cut. */
export const excludedScope = (note: string): string => lineAfter(note, /loại khỏi phạm vi\s*:\s*(.+)/iu);

/** A request is appealed once the AI turned it down and the requester sent it back to the owner. */
export async function isAppealed(env: Env, requestId: number): Promise<boolean> {
  const row = await env.DB.prepare("SELECT 1 AS hit FROM events WHERE request_id = ? AND kind = 'ai_auto_rejected' LIMIT 1")
    .bind(requestId).first<{ hit: number }>();
  return row !== null;
}

const tierLabel = (tier: string): string => (TRIAGE_TIER_LABELS[tier as keyof typeof TRIAGE_TIER_LABELS] ?? tier).toLowerCase();
const plannedLine = (request: Row): string => {
  const date = typeof request.planned_date === 'string' && request.planned_date ? request.planned_date : '';
  return date ? `Ngày dự kiến xong: ${date.split('-').reverse().join('/')}.` : 'Ngày dự kiến xong: sẽ báo bạn ngay khi xếp lịch.';
};

/** The approval note the requester reads: decision, reason, scope, priority, date, what they do next, disclosure. */
export function approvalNote(verdict: TriageVerdict, request: Row, why: string): string {
  const note = verdict.compliance_note ?? '';
  const cut = verdict.compliance === 'ok' ? '' : excludedScope(note);
  const path = verdict.compliance === 'ok' ? '' : compliantPath(note);
  const priority = PRIORITY_LABELS[(verdict.suggested_priority ?? request.priority) as Priority] ?? String(request.priority ?? '');
  return clip([
    path ? 'Quyết định: duyệt kèm điều kiện tuân thủ.' : 'Quyết định: duyệt.',
    `Lý do: ${why} ${verdict.reason}`.trim(),
    `Phạm vi được làm: ${path || 'như mô tả và tiêu chí nghiệm thu của yêu cầu'}.`,
    cut ? `Loại khỏi phạm vi: ${cut}` : '',
    `Ưu tiên: ${priority}; độ khó ${tierLabel(verdict.tier)}, ước tính khoảng ${verdict.estimate_hours} giờ.`,
    plannedLine(request),
    'Bạn cần làm gì: không cần làm gì thêm; chúng tôi sẽ báo khi bắt đầu, khi lịch thay đổi và khi bàn giao.',
    AI_DISCLOSURE,
  ].filter(Boolean).join('\n'), NOTE_MAX);
}

/** The rejection note: decision, reason, ground (with the cited rule when it is the law), alternative, appeal. */
export function rejectNote(verdict: TriageVerdict): string {
  const ground = verdict.reject_ground && verdict.reject_ground !== 'none' ? REJECT_GROUND_LABELS[verdict.reject_ground] : '';
  const basis = verdict.reject_ground === 'illegal' && verdict.compliance_note ? ` (${clip(verdict.compliance_note.split('\n')[0] ?? '', 300)})` : '';
  return clip([
    'Quyết định: chưa nhận yêu cầu này.',
    `Lý do: ${verdict.reason}`,
    `Căn cứ: ${ground}${basis}.`,
    `Bạn có thể làm thay: ${verdict.alternative?.trim() ?? ''}`,
    'Bạn cần làm gì: nếu cách thay thế phù hợp, gửi yêu cầu mới theo hướng đó; nếu không đồng ý hoặc có thêm thông tin, mở yêu cầu và bấm "Đề nghị chủ dự án xem lại" kèm lý do.',
    AI_DISCLOSURE,
  ].join('\n'), NOTE_MAX);
}

export interface RejectGuard { killSwitch: boolean; policyEnabled: boolean; appealed: boolean }

/**
 * Whether the AI may turn the request down itself. Only a sure reading qualifies: a named ground, a reason and an
 * alternative; never anything the owner alone decides (money, security, permissions, releases, legal), never the AI's
 * own proposals or the owner's own work, and never a request the requester already sent back to the owner. Pure.
 */
export function decideReject(verdict: TriageVerdict, request: Row, guard: RejectGuard): AutoDecision {
  const reasons: string[] = [];
  if (verdict.recommendation !== 'reject') reasons.push('AI không đề xuất từ chối');
  if (!verdict.reject_ground || verdict.reject_ground === 'none') reasons.push('chưa nêu căn cứ từ chối');
  if (verdict.reason.trim().length < 10) reasons.push('chưa nêu lý do cụ thể');
  if ((verdict.alternative ?? '').trim().length < 10) reasons.push('chưa nêu cách làm thay thế cho người gửi');
  if (verdict.owner_only !== false) reasons.push(verdict.owner_only_reason?.trim() || 'việc cần chủ dự án quyết');
  const word = sensitiveWord(`${String(request.title ?? '')}\n${String(request.description ?? '')}`);
  if (word) reasons.push(`nội dung nhắc đến "${word}"`);
  if (request.origin === 'ai_self' || request.origin === 'ai_grant' || request.origin === 'ai_roadmap' || request.origin === 'ai_upgrade') reasons.push('yêu cầu do AI tạo, chủ dự án quyết');
  if (request.requester_email === 'owner-direct') reasons.push('việc của chủ dự án');
  if (guard.appealed) reasons.push('người gửi đã đề nghị chủ dự án xem lại');
  if (guard.killSwitch) reasons.push('AI tự từ chối đang tắt trên toàn hệ thống');
  if (!guard.policyEnabled) reasons.push('dự án chưa bật AI tự quyết');
  return { approve: reasons.length === 0, reasons };
}

/**
 * Turns the request down on the owner's behalf when decideReject allows it. Returns true when it did. The decision is
 * recorded under the AI's name, e-mailed to the requester by the workflow, and the owner can still reopen it.
 */
export async function autoReject(env: Env, request: Row, verdict: TriageVerdict, pending: Promise<unknown>[]): Promise<boolean> {
  if (verdict.recommendation !== 'reject') return false;
  const id = request.id as number;
  const policy = await policyFor(env, request.project_id as string);
  const guard: RejectGuard = {
    killSwitch: env.TRIAGE_AUTO_REJECT === '0' || env.TRIAGE_AUTO_APPROVE === '0',
    policyEnabled: policy.enabled,
    appealed: await isAppealed(env, id),
  };
  const decision = decideReject(verdict, request, guard);
  if (!decision.approve) {
    console.info(JSON.stringify({ event: 'auto_reject_held', request: id, reason: decision.reasons[0] }));
    return false;
  }
  const ctx: Ctx = { env, actor: APPROVER, defer: (work) => { pending.push(work); } };
  try {
    await act(ctx, id, 'reject', { note: rejectNote(verdict) });
  } catch (error) {
    // Somebody acted on it meanwhile: their step stands.
    console.warn(JSON.stringify({ event: 'auto_reject_skipped', request: id, error: String(error) }));
    return false;
  }
  await eventStmt(ctx, id, 'ai_auto_rejected', `${verdict.reject_ground} · ${verdict.reason}`.slice(0, 1000), new Date().toISOString()).run();
  await env.DB.prepare('UPDATE triage SET auto_decision = ? WHERE request_id = ? AND request_updated_at = ?')
    .bind(JSON.stringify({ approve: false, rejected: true, reasons: [verdict.reason] }), id, request.updated_at).run();
  console.info(JSON.stringify({ event: 'auto_rejected', request: id, ground: verdict.reject_ground }));
  return true;
}
