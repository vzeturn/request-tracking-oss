import { invalid, type Env } from '../env';
import type { AcceptReviewDto } from '../shared';
import { currentCheckSql, effectiveVerdict, failingLines, loadAcceptReview, readVerdict, reviewRows, type FailingLine } from './acceptReview';
import { ACCEPTOR } from './aiLoop';
import { APPLIED, eventStmt, type Ctx } from './context';
import { proofMode } from './deliverProof';
import { reopenAnswerGate } from './reopenAnswers';
import { getSetting } from './settings';
import { partnerCheckHolds, partnerConfirmation, siteCheckGate, type GateEvent } from './siteCheck';
import { partnerWaived } from './acceptWaiverStore';
import { isSystemActor, openTasksBlock } from './openTasks';

/**
 * RT-1418: acceptance (one by one, in bulk, automatic) follows the AI check of the delivery that waits for it. While its
 * latest finished check is fail, missing_evidence or failed, accept is refused unless every line still not met has a
 * recorded waiver reason: a correction on the evidence card (dismissed / set met), or `waivers` given with the accept
 * (stored as dismissed corrections, each logged as an `accept_waiver` event). A check that gave no verdict ("failed")
 * needs one `waiver_reason` (the note of a single accept counts). Only the current delivery's check counts: after a
 * reopen the old verdict is history and the check runs again on the new delivery.
 * Setting `accept_ai_gate`: "refuse" (default), "flag" (let through, log `accept_ai_gate_flag`) or "off".
 */
export const ACCEPT_GATE_KEY = 'accept_ai_gate';
const REASON_MIN = 10;

type Row = Record<string, unknown>;
export type CheckState = 'pass' | 'fail' | 'missing_evidence' | 'failed' | 'none';
export interface CurrentCheck { id: number | null; state: CheckState; failing: FailingLine[] }

export interface AcceptGateInput {
  note?: string;
  /** Per line still not met: why it is accepted anyway, `[{ line, reason }]` (line as in the AI table, reason ≥ 10 chars). */
  waivers?: unknown;
  /** Why accept although the check gave no verdict; defaults to the note. */
  waiver_reason?: string;
  /** RT-1419: who checked the partner_check part, what and the result; defaults to the note. */
  partner_confirmation?: string;
}

const clip = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max)}…` : text);
const aiMode = async (env: Env) => proofMode(await getSetting(env, ACCEPT_GATE_KEY));

/** The latest finished AI check of the request's current delivery; "none" when it has none (yet). */
export async function currentCheck(env: Env, requestId: number): Promise<CurrentCheck> {
  const check = await env.DB.prepare(
    `SELECT c.id, c.state, c.verdict_json FROM accept_checks c JOIN requests r ON r.id = c.request_id
      WHERE c.request_id = ? AND r.delivered_at IS NOT NULL AND ${currentCheckSql()}
        AND c.state IN ('pass', 'missing_evidence', 'fail', 'failed') ORDER BY c.id DESC LIMIT 1`,
  ).bind(requestId).first<Row>();
  if (!check) return { id: null, state: 'none', failing: [] };
  const id = check.id as number;
  // No verdict, or one nobody can read (logged by readVerdict): the check reached no conclusion.
  const verdict = check.state === 'failed' || !check.verdict_json ? null : readVerdict(check.verdict_json, requestId, id);
  if (!verdict || verdict.criteria.length === 0) return { id, state: 'failed', failing: [] };
  const rows = await reviewRows(env, id, verdict);
  return { id, state: effectiveVerdict(rows), failing: failingLines(rows) };
}

function parseWaivers(value: unknown): Map<number, string> {
  const out = new Map<number, string>();
  if (!Array.isArray(value)) return out;
  for (const item of value.slice(0, 50)) {
    if (!item || typeof item !== 'object') continue;
    const line = Number((item as Row).line);
    const reason = typeof (item as Row).reason === 'string' ? ((item as Row).reason as string).trim() : '';
    if (Number.isInteger(line) && line > 0 && reason.length >= REASON_MIN) out.set(line, reason.slice(0, 500));
  }
  return out;
}

interface AiOutcome { problem: string; field: string; events: GateEvent[]; waived: { line: number; reason: string }[] }

function judgeAi(check: CurrentCheck, input: AcceptGateInput, note: string): AiOutcome {
  const ok: AiOutcome = { problem: '', field: '', events: [], waived: [] };
  if (check.state === 'none' || check.state === 'pass') return ok;
  if (check.state === 'failed') {
    const reason = (input.waiver_reason ?? note).trim();
    if (reason.length >= REASON_MIN) {
      return { ...ok, events: [{ kind: 'accept_waiver', detail: clip(`Kiểm AI #${check.id} không ra kết luận; nghiệm thu với lý do: ${reason}`, 1000) }] };
    }
    return {
      ...ok, field: 'note',
      problem: `Kiểm AI của lần bàn giao này không ra kết luận (#${check.id}). Ghi lý do nghiệm thu khi chưa có kết luận (ít nhất ${REASON_MIN} ký tự) hoặc chờ chạy lại kiểm AI.`,
    };
  }
  const given = parseWaivers(input.waivers);
  const open = check.failing.filter((f) => !given.has(f.line));
  if (open.length > 0) {
    return {
      ...ok, field: 'waivers',
      problem: clip(
        `Kiểm AI chưa đạt ${open.length} dòng (#${check.id}); nghiệm thu cần lý do bỏ qua từng dòng: ` +
        `${open.map((f) => `dòng ${f.line} (${clip(f.criterion, 80)})`).join('; ')}. ` +
        `Bấm "Bỏ qua kết luận" kèm lý do ở từng dòng của thẻ Bằng chứng, hoặc gửi waivers [{ line, reason }] (lý do ít nhất ${REASON_MIN} ký tự).`,
        1500,
      ),
    };
  }
  const waived = check.failing.map((f) => ({ line: f.line, reason: given.get(f.line)! }));
  const events = check.failing.map((f) => ({
    kind: 'accept_waiver', detail: clip(`Dòng ${f.line} (${clip(f.criterion, 120)}): bỏ qua khi nghiệm thu — ${given.get(f.line)}`, 1000),
  }));
  return { ...ok, events, waived };
}

/**
 * accept: throws INVALID when a gate refuses; otherwise returns the statements (waivers, events) that join the accept's
 * batch, guarded by its update.
 */
export async function acceptGate(ctx: Ctx, row: Row, input: AcceptGateInput): Promise<(at: string) => D1PreparedStatement[]> {
  const id = row.id as number;
  const note = (input.note ?? '').trim();
  const problems: string[] = [];
  const fields: Record<string, string> = {};
  const events: GateEvent[] = [];
  let waived: AiOutcome['waived'] = [];
  let checkId: number | null = null;
  // The AI acceptor only accepts on the pass it has just found (its check row is still running), so it is not held here.
  const ai = ctx.actor.id === ACCEPTOR.id ? 'off' : await aiMode(ctx.env);
  if (ai !== 'off') {
    const check = await currentCheck(ctx.env, id);
    const outcome = judgeAi(check, input, note);
    if (outcome.problem && ai === 'flag') events.push({ kind: 'accept_ai_gate_flag', detail: outcome.problem });
    else if (outcome.problem) { problems.push(outcome.problem); fields[outcome.field] = outcome.problem; }
    else { events.push(...outcome.events); waived = outcome.waived; checkId = check.id; }
  }
  // RT-1473: a partner_check the owner waived (acceptance_waivers) needs no confirmation.
  const partner = await partnerWaived(ctx.env, id)
    ? { problem: '', events: [] as GateEvent[], mode: 'off' }
    : await partnerConfirmation(ctx.env, ctx.actor, String(row.partner_check ?? ''), (input.partner_confirmation ?? note).trim());
  if (partner.problem && partner.mode === 'flag') events.push({ kind: 'accept_partner_check_flag', detail: partner.problem });
  else if (partner.problem) { problems.push(partner.problem); fields.note = partner.problem; }
  events.push(...partner.events);
  // RT-1525: no system or AI actor accepts while a task is open; the owner in person still may.
  const tasks = isSystemActor(ctx.actor.id) ? await openTasksBlock(ctx.env, id) : '';
  if (tasks) { problems.push(`${tasks} Hệ thống không tự nghiệm thu khi còn nhiệm vụ mở.`); fields.tasks = tasks; }
  if (problems.length > 0) throw invalid(problems.join(' '), fields);
  return (at) => [
    ...waived.map((w) => ctx.env.DB.prepare(
      `INSERT INTO accept_overrides (request_id, check_id, idx, decision, note, actor, actor_kind, created_at)
       SELECT ?, ?, ?, 'dismissed', ?, ?, ?, ? WHERE ${APPLIED}`,
    ).bind(id, checkId, w.line - 1, w.reason, ctx.actor.name, ctx.actor.kind, at, id, at)),
    ...events.map((e) => eventStmt(ctx, id, e.kind, e.detail, at, true)),
  ];
}

/** Why the system (auto-accept) must leave this delivery for a person; '' when it may accept. */
export async function systemAcceptBlock(env: Env, requestId: number, partnerCheck: unknown): Promise<string> {
  if (await openTasksBlock(env, requestId)) return 'open_tasks'; // RT-1525
  if (await partnerCheckHolds(env, partnerCheck) && !(await partnerWaived(env, requestId))) return 'partner_check';
  if ((await aiMode(env)) !== 'refuse') return '';
  const check = await currentCheck(env, requestId);
  return check.state === 'failed' || check.failing.length > 0 ? `ai_check_${check.state}` : '';
}

export interface DeliverGates { events: GateEvent[]; holdClose: boolean }

/**
 * deliver: RT-1419 (a site-only criterion needs partner_check), RT-1420 (after a reopen, answer each open line of the
 * latest AI check) and RT-1418 (while that check still has open lines, the delivery does not close by itself: it waits in
 * delivered so the check runs again on the new evidence). Throws INVALID when a gate refuses.
 */
export async function deliverGates(
  ctx: Ctx, row: Row, input: { verification?: string; partner_check?: string }, closes: boolean,
): Promise<DeliverGates> {
  const id = row.id as number;
  const review: AcceptReviewDto | null = await loadAcceptReview(ctx, id);
  const partnerCheck = (input.partner_check ?? '').trim();
  const events = [
    ...await siteCheckGate(ctx.env, String(row.acceptance_criteria ?? ''), partnerCheck, review),
    ...await reopenAnswerGate(ctx.env, id, review, [input.verification ?? '', partnerCheck]),
  ];
  const open = review ? failingLines(review.rows).length : 0;
  if (!closes || open === 0) return { events, holdClose: false };
  const gate = await aiMode(ctx.env);
  if (gate === 'off') return { events, holdClose: false };
  const detail = `Kiểm AI gần nhất (#${review!.check_id}) còn ${open} dòng chưa đạt: chờ kiểm AI chạy lại trên bàn giao này rồi mới nghiệm thu.`;
  if (gate === 'flag') return { events: [...events, { kind: 'deliver_close_flag', detail }], holdClose: false };
  return { events: [...events, { kind: 'deliver_close_held', detail }], holdClose: true };
}

/**
 * confirm_delivery: the team's own re-check closes a delivery only when nothing site-only is left without partner_check
 * and the current AI check has no open line (a person waives those, not the team). Returns events to log.
 */
export async function confirmGates(ctx: Ctx, row: Row, partnerCheck: string, closes: boolean): Promise<GateEvent[]> {
  const id = row.id as number;
  const events = await partnerWaived(ctx.env, id) ? [] : await siteCheckGate(ctx.env, String(row.acceptance_criteria ?? ''), partnerCheck.trim(), await loadAcceptReview(ctx, id));
  if (!closes) return events;
  const gate = await aiMode(ctx.env);
  if (gate === 'off') return events;
  const check = await currentCheck(ctx.env, id);
  if (check.state !== 'failed' && check.failing.length === 0) return events;
  const message = check.state === 'failed'
    ? `Kiểm AI của lần bàn giao này không ra kết luận (#${check.id}): chờ chạy lại kiểm AI hoặc để người nghiệm thu ghi lý do.`
    : clip(`Kiểm AI của lần bàn giao này còn ${check.failing.length} dòng chưa đạt (#${check.id}): ${check.failing.map((f) => `dòng ${f.line}`).join(', ')}. ` +
      'Bàn giao lại kèm bằng chứng cho từng dòng, hoặc để chủ dự án/người gửi bỏ qua dòng đó kèm lý do.', 1500);
  if (gate === 'flag') return [...events, { kind: 'confirm_ai_gate_flag', detail: message }];
  throw invalid(message, { verification: message });
}
