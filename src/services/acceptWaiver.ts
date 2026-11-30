import { AppError, forbidden, invalid, nowIso, type Env } from '../env';
import { isOwnerMode } from './ownerMode';
import { currentCheck } from './acceptGate';
import { sensitiveText } from './acceptWaiverStore';
import { eventStmt, isStaff, type Ctx } from './context';
import { loadRow } from './requests';

/**
 * Owner waiver of one acceptance line (RT-1473, ADR 0156). A line of the AI check, or the partner_check part, that has
 * no evidence and will not get any can be waived with a mandatory reason, only on a ground of the project owner:
 *  - the caller is the authenticated owner, or
 *  - owner mode (setting ai_owner_mode_until) is still running, or
 *  - the owner wrote a comment on this request, after the delivery, that says in words that it is accepted.
 * Never a line about law, money, customer data, or a request with owner_hold. The waiver is an accept_overrides row
 * (decision dismissed), so every gate already counts the line as met, plus an acceptance_waivers row and an event.
 */

const REASON_MIN = 10;
const ACCEPT_WORDS = /(chấp nhận|đồng ý|miễn trừ|bỏ qua|nghiệm thu|accept|approved?|waive)/i;
type Row = Record<string, unknown>;

export interface WaiveInput { line?: unknown; partner_check?: unknown; reason?: unknown; basis_comment_id?: unknown }
const noBasis = (message: string) => new AppError(403, 'NO_OWNER_BASIS', message);

/** The ground of the project owner for this call, or a refusal. */
async function ownerBasis(ctx: Ctx, env: Env, requestId: number, deliveredAt: string, commentId: unknown): Promise<{ basis: string; ref: string }> {
  if (ctx.actor.kind === 'owner' && !ctx.actor.id.startsWith('system:')) return { basis: 'owner_actor', ref: ctx.actor.id };
  const until = (await env.DB.prepare("SELECT value FROM settings WHERE key = 'ai_owner_mode_until'").first<string>('value')) ?? '';
  if (await isOwnerMode(env)) return { basis: 'owner_mode', ref: until };
  const id = Number(commentId);
  if (Number.isInteger(id) && id > 0) {
    const c = await env.DB.prepare('SELECT id, author_kind, body, created_at FROM comments WHERE id = ? AND request_id = ?').bind(id, requestId).first<Row>();
    if (c && c.author_kind === 'owner' && String(c.created_at) >= deliveredAt && ACCEPT_WORDS.test(String(c.body))) return { basis: 'owner_comment', ref: String(id) };
    throw noBasis('Bình luận đó không phải của chủ dự án, viết trước bàn giao này hoặc không ghi rõ chấp nhận.');
  }
  throw noBasis('Miễn trừ cần căn cứ của chủ dự án: chế độ chủ dự án (ai_owner_mode_until) còn hạn, hoặc basis_comment_id là bình luận của chủ dự án trên yêu cầu này ghi rõ chấp nhận.');
}

/**
 * opts.sensitive (RT-1598, code only, never from a tool call): the hub's self-accept under the owner's thresholds passes
 * the narrower owner-only rule (autonomyThresholds.ownerOnlyText), so a demo bill or a payment screen is waivable while
 * law, real-customer money and customer data stay refused.
 */
export async function waiveAcceptance(ctx: Ctx, requestId: number, input: WaiveInput, opts: { sensitive?: (text: string) => boolean } = {}) {
  const sensitive = opts.sensitive ?? sensitiveText;
  if (!isStaff(ctx)) throw forbidden();
  const row = await loadRow(ctx, requestId);
  if (row.status !== 'delivered' || !row.delivered_at) throw new AppError(409, 'WRONG_STATUS', 'Chỉ miễn trừ khi yêu cầu đang chờ nghiệm thu (delivered).');
  const reason = typeof input.reason === 'string' ? input.reason.trim() : '';
  if (reason.length < REASON_MIN) throw invalid(`Cần lý do miễn trừ (ít nhất ${REASON_MIN} ký tự).`, { reason: 'Bắt buộc.' });
  const partnerPart = input.partner_check === true;
  const lineNo = Number(input.line);
  if (partnerPart === (input.line !== undefined && input.line !== null)) throw invalid('Cho đúng một trong hai: line (số dòng kiểm AI, từ 1) hoặc partner_check=true.');
  if (Number(row.owner_hold ?? 0) === 1) throw new AppError(403, 'WAIVER_FORBIDDEN', 'Yêu cầu đang owner_hold: không miễn trừ nghiệm thu.');
  const env = ctx.env;
  const deliveredAt = String(row.delivered_at);
  let kind: 'ai_line' | 'partner_check' = 'partner_check';
  let criterion = '';
  let checkId: number | null = null;
  let line: number | null = null;
  if (partnerPart) {
    criterion = String(row.partner_check ?? '').trim();
    if (!criterion) throw invalid('Yêu cầu không có partner_check đang chờ.');
  } else {
    if (!Number.isInteger(lineNo) || lineNo < 1) throw invalid('line phải là số dòng của bảng kiểm AI, bắt đầu từ 1.');
    const check = await currentCheck(env, requestId);
    const failing = check.failing.find((f) => f.line === lineNo);
    if (!failing || check.id === null) throw invalid('Dòng này không còn chưa đạt trong kiểm AI của lần bàn giao hiện tại (chạy lại kiểm AI hoặc xem list_acceptance_blockers).');
    kind = 'ai_line'; criterion = failing.criterion; checkId = check.id; line = lineNo;
    if (sensitive(`${failing.criterion} ${failing.needed}`)) throw new AppError(403, 'WAIVER_FORBIDDEN', 'Dòng liên quan luật, tiền hoặc dữ liệu khách: không miễn trừ, chủ dự án nghiệm thu bằng tay.');
  }
  if (partnerPart && sensitive(criterion)) throw new AppError(403, 'WAIVER_FORBIDDEN', 'Phần kiểm tra liên quan luật, tiền hoặc dữ liệu khách: không miễn trừ.');
  const { basis, ref } = await ownerBasis(ctx, env, requestId, deliveredAt, input.basis_comment_id);
  const at = nowIso();
  const label = kind === 'partner_check' ? 'partner_check' : `dòng ${line}`;
  const stmts = [
    env.DB.prepare(
      `INSERT INTO acceptance_waivers (request_id, delivered_at, kind, check_id, line, criterion, reason, basis, basis_ref, actor, actor_kind, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(requestId, deliveredAt, kind, checkId, line, criterion.slice(0, 500), reason.slice(0, 500), basis, ref, ctx.actor.name, ctx.actor.kind, at),
    ...(kind === 'ai_line' ? [env.DB.prepare(
      `INSERT INTO accept_overrides (request_id, check_id, idx, decision, note, actor, actor_kind, created_at) VALUES (?, ?, ?, 'dismissed', ?, ?, ?, ?)`,
    ).bind(requestId, checkId, line! - 1, `Miễn trừ của chủ (${basis}): ${reason}`.slice(0, 500), ctx.actor.name, ctx.actor.kind, at)] : []),
    eventStmt(ctx, requestId, 'acceptance_waived', `Miễn trừ ${label} (${criterion.slice(0, 120)}) — ${reason} [căn cứ ${basis}${ref ? ` ${ref}` : ''}]`.slice(0, 1000), at),
  ];
  await env.DB.batch(stmts);
  console.info(JSON.stringify({ event: 'acceptance_waived', request: requestId, kind, line, basis, actor: ctx.actor.id }));
  return { request_id: requestId, waived: label, basis, reason };
}
