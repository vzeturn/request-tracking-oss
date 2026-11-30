import { toVerdict, type AcceptVerdict } from '../ai/acceptCheck';
import { invalid, notFound, nowIso, forbidden, type Env } from '../env';
import { ACCEPT_OVERRIDES, type AcceptOverrideDecision, type AcceptReviewDto, type AcceptReviewRow, type RequestDetail } from '../shared';
import { eventStmt, type Ctx } from './context';
import { getRequest, loadRow } from './requests';
import { ACCEPTOR } from './aiLoop';

/**
 * The AI acceptance check read box by box (RT-0396): each criterion's conclusion and what is still missing, and people's
 * corrections of it. The model can read a picture wrong, so the sender or the owner can set a conclusion right or
 * dismiss it; the correction is kept beside the model's verdict, never written over it, and is logged as an event.
 */

const canOverride = (ctx: Ctx): boolean => ctx.actor.kind === 'owner' || ctx.actor.kind === 'partner';

type Row = Record<string, unknown>;

/**
 * SQL test that an accept_checks row (alias c) belongs to the request's current delivery (alias r): its key is the
 * delivery time, or that time with an owner re-run suffix (acceptCheck.ts claim), and no person reopened the request since.
 * RT-1418: a reopen turns every earlier verdict into history, and the next delivery has a new time, so an old verdict is
 * never the current one. The AI acceptor's own send-back (acceptApply.ts) is that verdict's outcome, so it stays current
 * and people can still correct its lines. A function, not a constant: aiLoop and this module import each other's graph.
 */
export function currentCheckSql(): string {
  const acceptor = ACCEPTOR.name.replace(/'/g, "''");
  return `((c.delivered_at = r.delivered_at OR substr(c.delivered_at, 1, length(r.delivered_at) + 9) = r.delivered_at || '#recheck:')
    AND NOT EXISTS (SELECT 1 FROM events e WHERE e.request_id = c.request_id AND e.kind = 'action:reopen'
                     AND e.actor <> '${acceptor}' AND e.created_at >= c.created_at))`;
}

/** The rows of a verdict with people's corrections of check `checkId`: the latest correction of each row wins. */
export async function reviewRows(env: Env, checkId: number, verdict: AcceptVerdict): Promise<AcceptReviewRow[]> {
  const overrides = await env.DB.prepare(
    'SELECT idx, decision, note, actor, created_at FROM accept_overrides WHERE check_id = ? ORDER BY id',
  ).bind(checkId).all<Row>();
  const latest = new Map<number, Row>();
  for (const o of overrides.results) {
    if (o.decision === 'cleared') latest.delete(o.idx as number); else latest.set(o.idx as number, o);
  }
  return verdict.criteria.map((c, index) => {
    const o = latest.get(index);
    return {
      criterion: c.criterion, status: c.status, evidence: c.evidence, needed: c.needed, provider: c.provider,
      override: o
        ? { decision: o.decision as 'met' | 'not_met' | 'dismissed', note: String(o.note ?? ''), actor: String(o.actor), at: String(o.created_at) }
        : null,
    };
  });
}

/** A stored verdict, or null (logged) when it cannot be read. */
export function readVerdict(json: unknown, requestId: number, checkId: unknown): AcceptVerdict | null {
  try {
    return toVerdict(JSON.parse(String(json)));
  } catch (error) {
    console.warn(JSON.stringify({ event: 'accept_review_unreadable', request: requestId, check: checkId, error: String(error) }));
    return null;
  }
}

/**
 * The latest AI verdict of the request, of any delivery. `current` says whether it judged the delivery that now waits
 * for acceptance (or was accepted); a verdict of an earlier delivery is shown as such and can no longer be corrected.
 */
export async function loadAcceptReview(ctx: Ctx, requestId: number): Promise<AcceptReviewDto | null> {
  const check = await ctx.env.DB.prepare(
    `SELECT c.id, c.state, c.summary, c.created_at, c.verdict_json,
            CASE WHEN ${currentCheckSql()} THEN 1 ELSE 0 END AS current
       FROM accept_checks c JOIN requests r ON r.id = c.request_id
      WHERE c.request_id = ? AND c.verdict_json IS NOT NULL AND c.state IN ('pass', 'missing_evidence', 'fail') ORDER BY c.id DESC LIMIT 1`,
  ).bind(requestId).first<Row>();
  if (!check) return null;
  const verdict = readVerdict(check.verdict_json, requestId, check.id);
  if (!verdict) return null;
  const rows = await reviewRows(ctx.env, check.id as number, verdict);
  const current = Number(check.current) === 1;
  return {
    check_id: check.id as number, state: String(check.state), summary: String(check.summary ?? ''), at: String(check.created_at),
    rows, effective: effectiveVerdict(rows), can_override: current && canOverride(ctx), current,
  };
}

export interface FailingLine { line: number; criterion: string; needed: string }

/**
 * The rows still not met once people's corrections count (a row set to met or dismissed with a reason is waived),
 * numbered from 1 as in the AI check's table (RT-1418, RT-1420).
 */
export function failingLines(rows: Pick<AcceptReviewRow, 'criterion' | 'status' | 'needed' | 'override'>[]): FailingLine[] {
  return rows.flatMap((r, index) => {
    const status = r.override ? (r.override.decision === 'not_met' ? 'not_met' : 'met') : r.status;
    return status === 'met' ? [] : [{ line: index + 1, criterion: r.criterion, needed: r.needed }];
  });
}

/** The verdict once corrections count: a dismissed row counts as met, a corrected row takes its new status. */
export function effectiveVerdict(rows: Pick<AcceptReviewRow, 'status' | 'override'>[]): AcceptReviewDto['effective'] {
  const statuses = rows.map((r) => (r.override ? (r.override.decision === 'not_met' ? 'not_met' : 'met') : r.status));
  if (statuses.includes('not_met')) return 'fail';
  if (statuses.length === 0 || statuses.some((s) => s !== 'met')) return 'missing_evidence';
  return 'pass';
}

export interface OverrideInput { check_id?: unknown; index?: unknown; decision?: unknown; note?: unknown }

const DECISION_LABELS: Record<AcceptOverrideDecision, string> = {
  met: 'sửa thành Đạt', not_met: 'sửa thành Chưa đạt', dismissed: 'bỏ qua kết luận', cleared: 'bỏ phần sửa, theo lại kết luận AI',
};

export async function overrideAcceptRow(ctx: Ctx, requestId: number, input: OverrideInput): Promise<RequestDetail> {
  if (!canOverride(ctx)) throw forbidden();
  await loadRow(ctx, requestId);
  const decision = String(input.decision ?? '') as AcceptOverrideDecision;
  if (!(ACCEPT_OVERRIDES as readonly string[]).includes(decision)) throw invalid('Cách sửa không hợp lệ.', { decision: 'Chọn Đạt, Chưa đạt, Bỏ qua hoặc Bỏ phần sửa.' });
  const note = typeof input.note === 'string' ? input.note.trim() : '';
  if (note.length > 500) throw invalid('Lý do tối đa 500 ký tự.', { note: 'Tối đa 500 ký tự.' });
  if (decision !== 'cleared' && note.length < 5) throw invalid('Ghi lý do sửa kết luận.', { note: 'Nhập ít nhất 5 ký tự.' });
  const review = await loadAcceptReview(ctx, requestId);
  if (!review || review.check_id !== Number(input.check_id) || !review.current) {
    throw notFound('Kết luận nghiệm thu này không còn là bản mới nhất. Tải lại trang.');
  }
  const index = Number(input.index);
  const row = Number.isInteger(index) ? review.rows[index] : undefined;
  if (!row) throw invalid('Tiêu chí không hợp lệ.', { index: 'Không có tiêu chí này.' });
  const at = nowIso();
  await ctx.env.DB.batch([
    ctx.env.DB.prepare(
      `INSERT INTO accept_overrides (request_id, check_id, idx, decision, note, actor, actor_kind, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(requestId, review.check_id, index, decision, note, ctx.actor.name, ctx.actor.kind, at),
    eventStmt(ctx, requestId, 'accept_override', `Tiêu chí ${index + 1} (${row.criterion.slice(0, 120)}): ${DECISION_LABELS[decision]}${note ? ` — ${note}` : ''}`, at),
  ]);
  return getRequest(ctx, requestId);
}
