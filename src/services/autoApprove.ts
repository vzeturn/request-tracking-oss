import type { Actor, Env } from '../env';
import {
  PRIORITY_LABELS, SEVERITY_LABELS, TRIAGE_RECOMMENDATION_LABELS, TRIAGE_TIER_LABELS, TYPE_LABELS, isEmergency, requestCode,
  type RequestType, type TriageVerdict,
} from '../shared';
import { policyFor, type ApprovalPolicy } from './approvalPolicy';
import { eventStmt, type Ctx } from './context';
import { act } from './workflow';
import { approvalNote, isAppealed } from './aiDecision';
import { toTriage } from './requests';
import { isOwnerMode } from './ownerMode';

type Row = Record<string, unknown>;

// ---------- emergencies (ADR 0019/0020) ----------

/** Approves on the owner's behalf only an emergency the reading confirmed (ADR 0019); the owner is told by e-mail and push. */
const RESPONDER: Actor = { kind: 'owner', id: 'ai:emergency', name: 'Trợ lý AI (khẩn cấp)', source: 'web' };

/**
 * An emergency confirmed by the reading goes straight to work instead of waiting for the owner's approval: the
 * requester's own "urgent" counts for nothing until the AI agrees, and a request it cannot start or would reject
 * stays with the owner. The approval is recorded under the AI's name, and the owner can still stop it.
 */
export async function fastTrack(env: Env, request: Row, verdict: TriageVerdict, pending: Promise<unknown>[]): Promise<boolean> {
  if (env.TRIAGE_FAST_TRACK === '0' || ownerHeld(request)) return false;
  const severity = verdict.suggested_type === 'bug' && verdict.suggested_severity !== 'none' ? verdict.suggested_severity : null;
  if (!isEmergency(verdict.suggested_priority, severity)) return false;
  // Only a clean, compliant reading the AI would approve itself skips the owner (ADR 0020).
  if (verdict.completeness === 'blocked' || verdict.recommendation !== 'approve' || verdict.compliance !== 'ok') return false;
  const ctx: Ctx = { env, actor: RESPONDER, defer: (work) => { pending.push(work); } };
  const level = severity ? SEVERITY_LABELS[severity] : PRIORITY_LABELS[verdict.suggested_priority];
  const note = [
    `AI đánh giá đây là việc khẩn cấp (${level}): ${verdict.reason}`,
    'Đã chuyển xử lý ngay, không chờ duyệt. Chủ dự án vẫn có thể dừng hoặc huỷ nếu thấy chưa đúng.',
  ].join('\n');
  try {
    await act(ctx, request.id as number, 'approve', { note });
  } catch (error) {
    // Somebody acted on it meanwhile (approved, asked, rejected): their step stands.
    console.warn(JSON.stringify({ event: 'fast_track_skipped', request: request.id, error: String(error) }));
    return false;
  }
  console.info(JSON.stringify({ event: 'fast_tracked', request: request.id, priority: verdict.suggested_priority, severity }));
  return true;
}

// ---------- routine work (ADR 0028) ----------

/** Approves routine work on the owner's behalf, within the project's approval policy. */
export const APPROVER: Actor = { kind: 'owner', id: 'ai:approver', name: 'Trợ lý AI (tự duyệt)', source: 'web' };

export interface AutoDecision { approve: boolean; reasons: string[] }

/** A request only the owner may approve (`requests.owner_hold`, RT-0581). */
export const ownerHeld = (request: Row): boolean => Number(request.owner_hold ?? 0) === 1;
export const OWNER_HOLD_REASON = 'chỉ chủ dự án duyệt: yêu cầu cấp năng lực mở rộng quyền hoặc có thao tác phá huỷ';

/** The version of the rule a stored decision was made under; a hold from an older rule is decided again (RT-0419). */
export const RULE = 2;

/**
 * The cheap backstop under the model's owner_only (narrowed by RT-0419 to what is truly concerning): moving money,
 * secrets and credentials, user roles, mass deletion of data, legal. Matched on whole words over the normalised text;
 * a hit holds the request for the owner. Everyday words (giá, quyền, deploy, release, hoá đơn) no longer hold.
 */
const SENSITIVE: Array<[label: string, pattern: string]> = [
  'thanh toán', 'hoàn tiền', 'chuyển tiền', 'công nợ', 'mật khẩu', 'khoá bí mật', 'khoá riêng', 'phân quyền người dùng',
  'vai trò người dùng', 'xoá dữ liệu', 'xoá hàng loạt', 'xoá toàn bộ', 'hợp đồng', 'pháp lý',
  'payment', 'payments', 'refund', 'secret', 'secrets', 'password', 'credential', 'credentials', 'user roles',
  'private key', 'contract', 'legal',
].map((word): [string, string] => [word, word.replace(/[-\s]/g, '[-\\s]?')]);
const SENSITIVE_RE = SENSITIVE.map(([label, pattern]) => [label, new RegExp(`(?<![\\p{L}\\p{N}])${pattern.normalize('NFC')}(?![\\p{L}\\p{N}])`, 'u')] as const);

/** Combining tone marks in the order of the toned vowels below: grave, acute, hook, tilde, dot. */
const TONES = ['\u0300', '\u0301', '\u0309', '\u0303', '\u0323'];
const TONED_O = '\u00f2\u00f3\u1ecf\u00f5\u1ecd';
const TONED_U = '\u00f9\u00fa\u1ee7\u0169\u1ee5';
const OLD_OA = new RegExp(`([${TONED_O}])([ae])`, 'g');
const OLD_UY = new RegExp(`([${TONED_U}])y`, 'g');

/** Lower case, NFC, no markup, and the new tone placement ("hóa" → "hoá", "thủy" → "thuỷ"), so both spellings match. */
export function normalizeText(text: string): string {
  return text.normalize('NFC').toLowerCase()
    .replace(/<[^>]*>/g, ' ')
    .replace(OLD_OA, (_, o: string, v: string) => `o${v}${TONES[TONED_O.indexOf(o)]}`.normalize('NFC'))
    .replace(OLD_UY, (_, u: string) => `uy${TONES[TONED_U.indexOf(u)]}`.normalize('NFC'))
    .replace(/\s+/g, ' ');
}

const firstMatch = (res: ReadonlyArray<readonly [string, RegExp]>, text: string): string | null => {
  const normal = normalizeText(text);
  for (const [label, re] of res) if (re.test(normal)) return label;
  return null;
};

/** The first sensitive word in the text, or null. */
export const sensitiveWord = (text: string): string | null => firstMatch(SENSITIVE_RE, text);

/**
 * What makes a request for access destructive (ADR 0036): deleting or overwriting data, releases, money, revoking or
 * rotating access, other people's roles, and secrets that would leak. Such a grant waits for the owner.
 */
const DESTRUCTIVE: string[] = [
  'xoá', 'huỷ', 'ghi đè', 'khôi phục', 'đặt lại', 'thu hồi', 'tắt máy', 'tắt dịch vụ', 'dừng hệ thống', 'phát hành', 'triển khai', 'thanh toán',
  'hoàn tiền', 'chuyển tiền', 'tiền', 'công nợ', 'hoá đơn', 'mật khẩu', 'khoá riêng', 'khoá bí mật', 'toàn quyền',
  'phân quyền người dùng', 'vai trò người dùng',
  'delete', 'drop', 'truncate', 'wipe', 'purge', 'reset', 'overwrite', 'restore', 'revoke', 'rotate', 'shutdown',
  'deploy', 'deployment', 'release', 'go-live', 'go live', 'payment', 'payments', 'refund', 'billing', 'invoice',
  'password', 'private key', 'secret', 'secrets', 'superadmin', 'super admin', 'root access', 'full access', 'user roles',
];
const DESTRUCTIVE_RE = DESTRUCTIVE.map((word) => {
  const pattern = word.replace(/[-\s]/g, '[-\\s]?').normalize('NFC');
  return [word, new RegExp(`(?<![\\p{L}\\p{N}])${pattern}(?![\\p{L}\\p{N}])`, 'u')] as const;
});

/** The first destructive word in a request for access, or null. */
export const destructiveWord = (text: string): string | null => firstMatch(DESTRUCTIVE_RE, text);

/**
 * A request for access the AI filed (origin 'ai_grant', ADR 0036): approved unless it is destructive, flagged for
 * compliance, a likely duplicate, or the reading would reject it. The project's own policy does not hold it; only the
 * global kill switch does.
 */
export function decideGrant(verdict: TriageVerdict, request: Row, killSwitch: boolean): AutoDecision {
  const reasons: string[] = [];
  const word = destructiveWord(`${String(request.title ?? '')}\n${String(request.description ?? '')}`);
  if (word) reasons.push(`xin quyền có thao tác phá huỷ ("${word}"), cần chủ dự án duyệt`);
  if (verdict.compliance !== 'ok') reasons.push('cần cân nhắc về tuân thủ');
  if (verdict.recommendation === 'reject') reasons.push('AI đề xuất từ chối');
  if (verdict.duplicate_of !== null) reasons.push(`có thể trùng ${requestCode(verdict.duplicate_of)}`);
  if (killSwitch) reasons.push('AI tự duyệt đang tắt trên toàn hệ thống');
  return { approve: reasons.length === 0, reasons };
}

const tierLabel = (tier: string): string => (TRIAGE_TIER_LABELS[tier as keyof typeof TRIAGE_TIER_LABELS] ?? tier).toLowerCase();

/**
 * Whether the AI may approve this request for the owner. Every guard must hold; each failing one adds a reason, in
 * order of weight (the first is what the owner is told). Pure: the tests pin it.
 */
export function decide(verdict: TriageVerdict, request: Row, policy: ApprovalPolicy, appealed = false): AutoDecision {
  const reasons: string[] = [];
  // Only what is truly concerning waits for the owner (RT-0419): gaps, open questions, "discuss", hard or long work
  // and the AI's own proposals go ahead, and the working session settles the questions or asks while it works.
  if (verdict.owner_only) reasons.push(verdict.owner_only_reason?.trim() || 'việc cần chủ dự án quyết');
  const word = sensitiveWord(`${String(request.title ?? '')}\n${String(request.description ?? '')}`);
  if (word) reasons.push(`nội dung nhắc đến "${word}"`);
  if (verdict.compliance === 'violation') reasons.push('làm theo yêu cầu sẽ vi phạm luật hoặc tiêu chuẩn');
  if (appealed) reasons.push('người gửi đã đề nghị chủ dự án xem lại');
  if (verdict.recommendation === 'reject') reasons.push(`AI đề xuất: ${TRIAGE_RECOMMENDATION_LABELS.reject.toLowerCase()}`);
  if (verdict.completeness === 'blocked') reasons.push('thiếu thông tin');
  if (verdict.duplicate_of !== null) reasons.push(`có thể trùng ${requestCode(verdict.duplicate_of)}`);
  if (!policy.tiers.includes(verdict.tier)) reasons.push(`độ khó "${tierLabel(verdict.tier)}" không tự duyệt`);
  if (verdict.estimate_hours > policy.max_hours) reasons.push(`ước tính ${verdict.estimate_hours} giờ, quá ${policy.max_hours} giờ`);
  const types = new Set<string>([String(request.type ?? ''), verdict.suggested_type]);
  const excluded = policy.exclude_types.find((type) => types.has(type));
  if (excluded) reasons.push(`loại "${TYPE_LABELS[excluded as RequestType]}" không tự duyệt`);
  // Last: a request that would otherwise qualify tells the owner the switch is what holds it.
  if (!policy.enabled) reasons.push('dự án chưa bật AI tự duyệt');
  return { approve: reasons.length === 0, reasons };
}

/** Reads a stored decision; null when there is none or it cannot be read (logged). */
export function readDecision(text: unknown): AutoDecision | null {
  if (typeof text !== 'string' || !text) return null;
  try {
    const value = JSON.parse(text) as Partial<AutoDecision>;
    return typeof value.approve === 'boolean' && Array.isArray(value.reasons) ? { approve: value.approve, reasons: value.reasons.map(String) } : null;
  } catch (error) {
    console.warn(JSON.stringify({ event: 'auto_decision_unreadable', error: String(error) }));
    return null;
  }
}

async function approveFor(env: Env, request: Row, verdict: TriageVerdict, policy: ApprovalPolicy, pending: Promise<unknown>[]): Promise<boolean> {
  const ctx: Ctx = { env, actor: APPROVER, defer: (work) => { pending.push(work); } };
  const id = request.id as number;
  const why = request.origin === 'ai_grant'
    ? 'AI tự duyệt yêu cầu cấp quyền cho trợ lý AI: không có thao tác phá huỷ (xoá, ghi đè, phát hành, tiền, lộ khoá bí mật), được làm trước với ưu tiên cao.'
    : `AI tự duyệt thay chủ dự án: việc mức ${tierLabel(verdict.tier)}, ước tính khoảng ${verdict.estimate_hours} giờ, không chạm tiền, bảo mật, phân quyền hay phát hành.`;
  const note = approvalNote(verdict, request, why);
  try {
    await act(ctx, id, 'approve', { note });
  } catch (error) {
    // Somebody acted on it meanwhile (approved, asked, rejected): their step stands.
    console.warn(JSON.stringify({ event: 'auto_approve_skipped', request: id, error: String(error) }));
    return false;
  }
  const detail = `Độ khó ${tierLabel(verdict.tier)} · ${verdict.estimate_hours} giờ (giới hạn ${policy.max_hours} giờ) · ${verdict.reason}`.slice(0, 1000);
  await eventStmt(ctx, id, 'ai_auto_approved', detail, new Date().toISOString()).run();
  console.info(JSON.stringify({ event: 'auto_approved', request: id, tier: verdict.tier, hours: verdict.estimate_hours }));
  return true;
}

/**
 * Decides for a request the pre-review just read (and did not fast-track or ask about), approves it when it
 * qualifies, and records the decision on the reading either way.
 */
export async function autoApprove(env: Env, request: Row, verdict: TriageVerdict, pending: Promise<unknown>[]): Promise<AutoDecision> {
  // Only the owner approves a held request (RT-0581): no rule, policy or reading can approve it.
  if (ownerHeld(request)) return { approve: false, reasons: [OWNER_HOLD_REASON] };
  const policy = await policyFor(env, request.project_id as string);
  // Owner mode (RT-0712): the AI decides as the owner would; only a breach of law or an explicit owner hold stops it.
  if (await isOwnerMode(env)) {
    const decided: AutoDecision = verdict.compliance === 'violation'
      ? { approve: false, reasons: ['làm theo yêu cầu sẽ vi phạm luật hoặc tiêu chuẩn'] }
      : await approveFor(env, request, verdict, policy, pending) ? { approve: true, reasons: [] } : { approve: false, reasons: ['đã có người xử lý trước'] };
    await env.DB.prepare('UPDATE triage SET auto_decision = ? WHERE request_id = ? AND request_updated_at = ?')
      .bind(JSON.stringify({ ...decided, rule: 'owner_mode' }), request.id, request.updated_at).run();
    return decided;
  }
  let decision = request.origin === 'ai_grant'
    ? decideGrant(verdict, request, env.TRIAGE_AUTO_APPROVE === '0')
    : decide(verdict, request, policy, await isAppealed(env, request.id as number));
  if (decision.approve && !(await approveFor(env, request, verdict, policy, pending))) {
    decision = { approve: false, reasons: ['đã có người xử lý trước'] };
  }
  await env.DB.prepare('UPDATE triage SET auto_decision = ? WHERE request_id = ? AND request_updated_at = ?')
    .bind(JSON.stringify({ ...decision, rule: RULE }), request.id, request.updated_at).run();
  return decision;
}

/**
 * Looks again at submitted requests the AI held under an earlier, stricter rule (RT-0419): the stored reading is
 * decided again under today's rule and policy, and approved when nothing concerning holds it. No model call is paid.
 */
export async function reconsiderHeld(env: Env): Promise<number> {
  if (env.TRIAGE_AUTO_APPROVE === '0') return 0;
  const ownerMode = await isOwnerMode(env);
  // Owner mode: the AI is the owner, so holds the goal planner filed for an owner-approval goal are lifted (updated_at untouched
  // so the stored reading still matches and is decided again below).
  if (ownerMode) {
    await env.DB.prepare(
      `UPDATE requests SET owner_hold = 0 WHERE owner_hold = 1 AND status = 'submitted' AND origin = 'ai_self'
         AND id IN (SELECT request_id FROM goal_requests)`,
    ).run();
  }
  const ruleMark = ownerMode ? '"owner_mode"' : String(RULE);
  const { results } = await env.DB.prepare(
    `SELECT r.*, t.summary AS t_summary, t.completeness AS t_completeness, t.questions AS t_questions,
       t.suggested_type AS t_suggested_type, t.suggested_priority AS t_suggested_priority, t.suggested_severity AS t_suggested_severity,
       t.tier AS t_tier, t.estimate_hours AS t_estimate_hours, t.related AS t_related, t.risks AS t_risks,
       t.recommendation AS t_recommendation, t.reason AS t_reason, t.duplicate_of AS t_duplicate_of, t.covers_more AS t_covers_more,
       t.compliance AS t_compliance, t.compliance_note AS t_compliance_note, t.quick_answers AS t_quick_answers,
       t.proposed_title AS t_proposed_title, t.proposed_description AS t_proposed_description, t.proposed_criteria AS t_proposed_criteria,
       t.handling AS t_handling, t.owner_only AS t_owner_only, t.owner_only_reason AS t_owner_only_reason,
       t.reject_ground AS t_reject_ground, t.alternative AS t_alternative, t.asked AS t_asked, t.created_at AS t_created_at
     FROM requests r JOIN triage t ON t.request_id = r.id AND t.request_updated_at = r.updated_at
     WHERE r.status = 'submitted' AND t.state = 'ok' AND t.auto_decision LIKE '%"approve":false%' AND t.auto_decision NOT LIKE ?
     ORDER BY r.id LIMIT 20`,
  ).bind(`%"rule":${ruleMark}%`).all<Row>();
  let approved = 0;
  const pending: Promise<unknown>[] = [];
  for (const row of results) {
    const reading: Row = {};
    for (const [key, value] of Object.entries(row)) if (key.startsWith('t_')) reading[key.slice(2)] = value;
    const verdict = toTriage(reading) as TriageVerdict;
    const decision = await autoApprove(env, row, verdict, pending);
    if (decision.approve) approved += 1;
  }
  await Promise.allSettled(pending);
  if (results.length) console.info(JSON.stringify({ event: 'held_reconsidered', looked: results.length, approved }));
  return approved;
}
