import { AppError, forbidden, invalid } from '../env';
import { addComment, answerChoices, answerOption, answerText, setWaiting, type WaitingInput } from './workflow';
import { eventStmt, isStaff, type Ctx } from './context';
import { getRequest, loadRow } from './requests';
import { requestImacAccess } from './imacAccess';
import {
  HUB_ANSWERER, KEPT_MORE, accessAsk, isAccessTopic, parseOptionsInput, recommendedOf, tierOf, validateAsk, type DecisionAsk, type DecisionOption,
} from './decisionAsk';
import { askOwner, hubDecides, loadDecision, markDecision, type DecisionRow } from './decisions';
import { normalizeText } from './autoApprove';
import { autonomyPause } from './autonomyPause';
import { loadTuning } from './dispatchTuning';
import { KEPT, isLoop, LOOP_REPEATS, LOOP_WINDOW_MS, ownerOnly, waitFingerprint } from './ownerWaits';
import type { RequestDetail } from '../shared';

/**
 * Answering a decision card (RT-0864, ADR 0115): a button, a multi-select or "Khác…" text on Discord. The answer is the
 * owner's reply on the request (same path as a tap on the request card: a comment, and the wait becomes due so the
 * request is dispatched again at once). A grant option then files the grant request and parks the stuck request on it
 * as today's request_imac_access does; its delivery resumes the stuck request (resumeHubWaits / blocker trigger).
 */

export interface DecisionAnswer { indexes?: number[]; text?: string }
export interface AnsweredDecision { ask: DecisionRow; answer: string; request: RequestDetail; grant: string }

export async function answerDecision(ctx: Ctx, askId: number, input: DecisionAnswer): Promise<AnsweredDecision> {
  // Only the owner answers owner asks; the hub answers its own when the ask is filed (hubDecides), never from here.
  if (ctx.actor.kind !== 'owner') throw forbidden('Chỉ chủ dự án trả lời câu hỏi quyết định này.');
  const ask = await loadDecision(ctx.env, askId);
  if (ask.status !== 'open') throw new AppError(409, 'WRONG_STATUS', 'Câu hỏi này đã được trả lời hoặc không còn chờ.');
  const typed = (input.text ?? '').trim();
  const indexes = [...new Set(input.indexes ?? [])];
  if (!typed && indexes.length === 0) throw invalid('Chọn một phương án hoặc nhập câu trả lời.');
  if (!typed && indexes.some((index) => !Number.isInteger(index) || index < 0 || index >= ask.ask.options.length)) {
    throw invalid('Phương án không hợp lệ.', { index: 'Chọn trong các phương án được đưa ra.' });
  }
  if (!typed && indexes.length > 1 && !ask.ask.multiSelect) throw invalid('Câu hỏi này chỉ chọn một phương án.');
  const picked = indexes.map((index) => ask.ask.options[index]).filter((option): option is DecisionOption => option !== undefined);
  const answer = typed || picked.map((option) => option.label).join('; ');
  try {
    if (typed) await answerText(ctx, ask.request_id, typed);
    else if (indexes.length === 1) await answerOption(ctx, ask.request_id, indexes[0]);
    else await answerChoices(ctx, ask.request_id, indexes);
  } catch (error) {
    // The request no longer waits on this question (answered on the web, cancelled): the card is closed, the error goes up.
    if (error instanceof AppError && error.status === 409) {
      await markDecision(ctx.env, askId, 'closed', 'Câu hỏi đã được trả lời nơi khác.', ctx.actor.name);
    }
    throw error;
  }
  if (!(await markDecision(ctx.env, askId, 'answered', answer, ctx.actor.name))) {
    throw new AppError(409, 'WRONG_STATUS', 'Câu hỏi này vừa được trả lời ở nơi khác.');
  }
  let grant = '';
  const value = picked.length === 1 && !typed ? picked[0]?.value : undefined;
  if (ask.source === 'imac_access' && (value === 'grant_org' || value === 'grant_project')) {
    const filed = await requestImacAccess(ctx, ask.request_id, ask.context, value === 'grant_org' ? 'org' : 'project');
    grant = filed.grant;
  }
  const answered = await loadDecision(ctx.env, askId);
  return { ask: answered, answer, request: await getRequest(ctx, ask.request_id), grant };
}

/** Marks an ask closed (its question was answered elsewhere) and collapses its card. */
export async function closeDecision(ctx: Ctx, askId: number): Promise<DecisionRow> {
  await markDecision(ctx.env, askId, 'closed', 'Câu hỏi đã được trả lời nơi khác.', ctx.actor.name);
  return loadDecision(ctx.env, askId);
}

export interface WaitDecisionInput extends WaitingInput {
  question?: string; header?: string; multi_select?: boolean; analysis?: { need?: string; why?: string; impact_if_no?: string };
}
export interface WaitDecisionResult { request: RequestDetail; decided_by: '' | 'hub' | 'owner'; decision: string }

/** A missing key or key file: request_capability supplies it into the kit, the owner is not asked (RT-0937). */
const MISSING_KEY = /(thiếu|cần|chưa có|không có|missing|need|needs|no)\s.{0,40}(khoá|khóa|api key|\bkey\b|token|secret|credential|chứng chỉ ký|keystore|\.p8|\.p12)/iu;

/** The hub already answered this same question on this request LOOP_REPEATS times in the window: the owner looks (content-based loop guard, RT-1048). */
async function isRepeat(ctx: Ctx, id: number, print: string): Promise<boolean> {
  const since = new Date(Date.now() - LOOP_WINDOW_MS).toISOString();
  const { results } = await ctx.env.DB.prepare("SELECT ask FROM decision_asks WHERE request_id = ? AND answered_by = ? AND created_at >= ?")
    .bind(id, HUB_ANSWERER, since).all<{ ask: string }>();
  const same = (results ?? []).filter((row) => {
    try { return waitFingerprint(String((JSON.parse(row.ask) as { question?: string }).question ?? '')) === print; } catch { return false; }
  }).length;
  return same >= LOOP_REPEATS;
}

/**
 * set_waiting for the MCP tool. An owner wait about a permission or access, one given rich options, or (RT-0937) any
 * owner wait an AI session sets with options, is a decision ask: within the hub's autonomy the hub answers it at once
 * with the recommended option and the work goes on (nothing parks; the session reads `decision`); outside it (money,
 * legal, customer data, passwords, secrets, a physical step, acceptance) the request waits on the owner with one
 * decision card. A missing key is refused with the way to get it. Every other wait is set exactly as before.
 */
export async function waitOrDecide(ctx: Ctx, id: number, input: WaitDecisionInput): Promise<WaitDecisionResult> {
  const plain = async (): Promise<WaitDecisionResult> => ({ request: await setWaiting(ctx, id, input), decided_by: '', decision: '' });
  if ((input.waiting_on ?? '').trim() !== 'owner') return plain();
  const note = (input.note ?? '').trim();
  const topic = `${note} ${input.question ?? ''}`;
  const rich = Array.isArray(input.options) && input.options.some((option) => option !== null && typeof option === 'object');
  const agentAsk = ctx.actor.kind === 'agent' && Array.isArray(input.options) && input.options.length > 0
    && (await loadTuning(ctx.env)).owner_wait_auto_answer;
  // RT-1048: an AI owner wait with no options that is not one of the kept kinds is decided by the hub as well.
  const normal = normalizeText(topic);
  const bareAsk = ctx.actor.kind === 'agent' && !agentAsk && !rich && !isAccessTopic(topic) && note.length >= 10 && !ownerOnly(normal)
    && !KEPT_MORE.test(normal) && !MISSING_KEY.test(topic) && (await loadTuning(ctx.env)).owner_wait_auto_answer
    && !(await autonomyPause(ctx.env)).paused;
  if (!rich && !agentAsk && !bareAsk && !isAccessTopic(topic)) return plain();
  if (!isStaff(ctx)) throw forbidden();
  const row = await loadRow(ctx, id);
  if (row.status !== 'in_progress') return plain(); // setWaiting says why
  if (note.length < 10) return plain();
  if (ctx.actor.kind === 'agent' && MISSING_KEY.test(topic) && !isAccessTopic(topic) && !KEPT.test(topic)) {
    throw invalid('Thiếu khoá không phải câu hỏi cho chủ dự án (RT-0937).', {
      waiting_on: 'Gọi request_capability (tên khoá + lý do): iMac đưa khoá vào kit và yêu cầu tự chạy lại. Thiếu quyền/truy cập: request_imac_access.',
    });
  }
  if (bareAsk) {
    if (await isLoop(ctx, id, waitFingerprint(note))) return plain();
    const line = 'Trong thẩm quyền của AI (RT-1048): tự quyết theo phương án tốt nhất và quy tắc hiện hành, làm tiếp, ghi quyết định vào bình luận; không chờ owner.';
    const request = await setWaiting(ctx, id, { waiting_on: 'scheduled', resume_at: new Date(Date.now() + 60_000).toISOString(), note: line });
    await eventStmt(ctx, id, 'owner_wait_auto_answered', `${waitFingerprint(note)}|tự quyết`.slice(0, 300), new Date().toISOString()).run();
    return { request, decided_by: 'hub', decision: line };
  }
  const given = parseOptionsInput(input.options);
  const analysis = input.analysis ?? {};
  const ask: DecisionAsk = given
    ? validateAsk({
      question: input.question || note.slice(0, 300), header: input.header || 'Cần quyết định', options: given,
      multiSelect: input.multi_select === true,
      analysis: { need: analysis.need || note.slice(0, 300), why: analysis.why || note.slice(0, 300), impactIfNo: analysis.impact_if_no || 'Yêu cầu dừng ở phần này cho đến khi có quyết định.' },
    })
    : accessAsk({ requestId: id, missing: [analysis.need || note.slice(0, 300)], why: analysis.why || note, projectId: String(row.project_id), ownerTier: false, impactIfNo: analysis.impact_if_no });
  if (await isRepeat(ctx, id, waitFingerprint(ask.question))) return plain(); // the same question again: the owner looks
  const context = { missing: [analysis.need || note.slice(0, 300)], why: analysis.why || note, project_id: String(row.project_id) };
  const tier = tierOf(ask, note, (await autonomyPause(ctx.env)).paused);
  if (tier.tier === 'owner') {
    const shown = given ? ask : accessAsk({ requestId: id, missing: context.missing, why: context.why, projectId: context.project_id, ownerTier: true, impactIfNo: analysis.impact_if_no });
    await askOwner(ctx, id, 'set_waiting', shown, context, tier, note);
    return { request: await getRequest(ctx, id), decided_by: 'owner', decision: `Chờ chủ dự án chọn trên thẻ quyết định (${tier.reason}).` };
  }
  const line = await hubDecides(ctx, id, 'set_waiting', ask, context, tier);
  const value = recommendedOf(ask).value;
  if (value === 'grant_org' || value === 'grant_project') {
    const filed = await requestImacAccess(ctx, id, context, value === 'grant_org' ? 'org' : 'project');
    return { request: await getRequest(ctx, id), decided_by: 'hub', decision: `${line} ${filed.note}` };
  }
  await addComment(ctx, id, { body: line, internal: true });
  return { request: await getRequest(ctx, id), decided_by: 'hub', decision: `${line} Làm tiếp theo lựa chọn này.` };
}
