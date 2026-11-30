import { AppError, nowIso, type Env } from '../env';
import { STATUS_LABELS, requestCode, type RequestDetail } from '../shared';
import { sensitiveText } from './acceptWaiverStore';
import { eventStmt, type Ctx } from './context';
import { deliverAssistOn } from './deliverAssist';
import { notify } from './notify';
import { createRequest, type CreateOptions } from './requests';

/**
 * RT-1533: a delivery the team verified whose only open part is what a person must check (partner_check) no longer
 * waits in delivered. That part becomes a child request, filed through the usual createRequest path and handed over
 * at once as delivered with the same partner_check, so the person accepts it there; the parent closes now. Both are
 * linked by events and by text (the child names its parent, the parent's verification names the child). Never for a
 * check about law, money or customer data, never for a child itself, and only while the deliver assist is on.
 */

export const SPLIT_EVENT = 'partner_check_split';
export const CHILD_EVENT = 'partner_check_child';
export const SPLIT_FAILED_EVENT = 'partner_check_split_failed';

/** Mirrors workflow's self-check: what was verified, what is left to a person, whether it closes. */
export interface SelfCheck { verification: string; partnerCheck: string; closes: boolean }
export interface SplitPlan { check: SelfCheck; partnerCheck: string }
export interface SplitEvent { kind: string; detail: string }
export interface SplitOutcome { check: SelfCheck; childId: number | null; events: SplitEvent[] }
export interface SplitDeps {
  createRequest: (ctx: Ctx, raw: unknown, options?: CreateOptions) => Promise<Pick<RequestDetail, 'id'>>;
}

const clip = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

async function isSplitChild(env: Env, id: number): Promise<boolean> {
  const hit = await env.DB.prepare('SELECT 1 AS hit FROM events WHERE request_id = ? AND kind = ? LIMIT 1').bind(id, CHILD_EVENT).first<{ hit: number }>();
  return hit !== null;
}

/** The plan of a split (the parent's check as if nothing were left to a person), or null when it does not apply. */
export async function planPartnerSplit(env: Env, row: Record<string, unknown>, check: SelfCheck, nowMs: number): Promise<SplitPlan | null> {
  const partnerCheck = check.partnerCheck.trim();
  if (!check.verification || !partnerCheck || sensitiveText(partnerCheck)) return null;
  if (!(await deliverAssistOn(env, nowMs))) return null;
  if (await isSplitChild(env, row.id as number)) return null;
  return { partnerCheck, check: { verification: check.verification, partnerCheck: '', closes: true } };
}

function childInput(row: Record<string, unknown>, partnerCheck: string): Record<string, unknown> {
  const parent = requestCode(row.id as number);
  return {
    project_id: row.project_id, type: 'question', priority: row.priority,
    title: clip(`Kiểm tra tại chỗ cho ${parent}: ${String(row.title ?? '')}`, 150),
    description: `Phần chỉ người gửi kiểm tra được, tách từ ${parent} khi bàn giao để yêu cầu chính được nghiệm thu ngay (RT-1533).\n\n${partnerCheck}`,
    ...(row.tenant_id ? { tenant_id: row.tenant_id, tenant_name: row.tenant_name } : {}),
  };
}

/** Hands the new child over as delivered with the partner_check; the child names its parent in an event. */
async function deliverChild(ctx: Ctx, childId: number, parentId: number, partnerCheck: string): Promise<void> {
  const parent = requestCode(parentId);
  const at = nowIso();
  const db = ctx.env.DB;
  const results = await db.batch([
    db.prepare(
      `UPDATE requests SET status = 'delivered', started_at = ?, delivered_at = ?, solution = ?, result = ?, verification = ?,
         partner_check = ?, updated_at = ? WHERE id = ? AND status = 'approved'`,
    ).bind(
      at, at, `Tách từ ${parent}: phần đội làm đã tự kiểm tra và đóng ở yêu cầu chính.`,
      'Chờ người gửi kiểm tra theo phần cần kiểm tra rồi bấm nghiệm thu.',
      `Nơi kiểm tra: ${parent} -> phần đội làm đã tự kiểm tra ở yêu cầu chính; phần còn lại chỉ người gửi kiểm tra được.`,
      partnerCheck, at, childId,
    ),
    eventStmt(ctx, childId, 'action:deliver', `${STATUS_LABELS.approved} → ${STATUS_LABELS.delivered}`, at, true),
    eventStmt(ctx, childId, CHILD_EVENT, `Phần cần người kiểm tra tách từ ${parent} (RT-1533).`, at, true),
  ]);
  if ((results[0]?.meta.changes ?? 0) === 0) throw new AppError(409, 'CONFLICT', `Yêu cầu con ${requestCode(childId)} không còn ở trạng thái đã duyệt.`);
}

/** Cancels a child whose parent did not close after all (a failed step, or the parent's update lost a race). */
export async function undoSplit(ctx: Ctx, childId: number, parentId: number): Promise<void> {
  const at = nowIso();
  const db = ctx.env.DB;
  await db.batch([
    db.prepare("UPDATE requests SET status = 'cancelled', closed_at = ?, updated_at = ? WHERE id = ? AND status IN ('approved', 'delivered')")
      .bind(at, at, childId),
    eventStmt(ctx, childId, 'action:cancel', `Huỷ: bàn giao của ${requestCode(parentId)} không đóng nên phần kiểm tra ở lại yêu cầu chính.`, at, true),
  ]);
}

/**
 * Carries out a planned split when the parent would close with it (`wouldClose`); otherwise the parent keeps its
 * verified check. A failure leaves the parent's delivery exactly as without the assist, logged and recorded as an event.
 */
export async function splitPartnerCheck(
  ctx: Ctx, row: Record<string, unknown>, plan: SplitPlan, verified: SelfCheck, wouldClose: boolean,
  deps: SplitDeps = { createRequest },
): Promise<SplitOutcome> {
  if (!wouldClose) return { check: verified, childId: null, events: [] };
  const parentId = row.id as number;
  let childId: number | null = null;
  try {
    childId = (await deps.createRequest(ctx, childInput(row, plan.partnerCheck), { ownerDirect: true })).id;
    await deliverChild(ctx, childId, parentId, plan.partnerCheck);
  } catch (error) {
    console.error(JSON.stringify({ event: SPLIT_FAILED_EVENT, request: parentId, child: childId, error: String(error) }));
    if (childId !== null) await undoChild(ctx, childId, parentId);
    return { check: verified, childId: null, events: [{ kind: SPLIT_FAILED_EVENT, detail: clip(`Không tách được phần cần người kiểm tra: ${String(error)}`, 500) }] };
  }
  const code = requestCode(childId);
  notify(ctx, childId, `Cần bạn kiểm tra tại chỗ cho ${requestCode(parentId)}`, plan.partnerCheck, { level: 'action' });
  return {
    childId,
    check: { ...plan.check, verification: `${plan.check.verification}\n\nPhần chỉ người gửi kiểm tra được đã tách sang ${code} (RT-1533): ${clip(plan.partnerCheck, 300)}` },
    events: [{ kind: SPLIT_EVENT, detail: `Phần cần người kiểm tra (partner_check) tách sang ${code}; yêu cầu chính nghiệm thu ngay.` }],
  };
}

/** undoSplit inside the failure path: its own failure is logged, never hides the first one. */
async function undoChild(ctx: Ctx, childId: number, parentId: number): Promise<void> {
  try {
    await undoSplit(ctx, childId, parentId);
  } catch (error) {
    console.error(JSON.stringify({ event: 'partner_check_split_undo_failed', request: parentId, child: childId, error: String(error) }));
  }
}
