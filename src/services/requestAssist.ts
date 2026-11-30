// Assistant inside a request (RT-0518 A3): summary, Q&A and a draft reply on one request, for the owner and the agent.
// The request's own data (as the caller may see it) goes to the cheap model as untrusted data; the answer is checked
// (parseAssistAnswer) and nothing is saved or posted. Any problem (no key, a budget refusal, a failed call, an invalid
// answer) is HTTP 200 `{ok:false, reason}` with a Vietnamese reason, never a 500.
// Cost bound: this feature's own spend per Vietnam day (DAY_CAP_USD, 7 x 0.15 = 1.05 USD a week at most; with the search cap of A4 the slices stay under 2 USD a week) and CALL_LIMIT
// calls per person per day, kept in one `settings` row (no new table), on top of the shared assist and hub budgets.
import { AppError, forbidden, invalid, type Env } from '../env';
import { route } from '../ai/models';
import { usageOf } from '../ai/usage';
import type { OpsClient } from '../ai/opsAgent';
import {
  ASSIST_KINDS, ASSIST_MAX_TOKENS, INPUT_MAX_CHARS, QUESTION_MAX, parseAssistAnswer, requestAssistPrompt, type AssistKind,
} from '../ai/requestAssistPrompt';
import { requestCode, type RequestAssistResult, type RequestDetail } from '../shared';
import { assertAssistBudget } from './aiAssist';
import { recordUsage } from './aiusage';
import { isStaff, type Ctx } from './context';
import { getRequest } from './requests';
import { casSetting, vnDay } from './todayBox';

export const USAGE_KEY = 'request_assist_day';
/** This feature's spend per Vietnam day, in USD. */
export const DAY_CAP_USD = 0.15;
/** Calls per person per Vietnam day. */
export const CALL_LIMIT = 30;
const STATE_ATTEMPTS = 5;
const COMMENTS_SHOWN = 20;
const COMMENT_CHARS = 1_500;
const FIELD_CHARS = 2_500;

type AssistOff = Extract<RequestAssistResult, { ok: false }>;
type AssistResult = RequestAssistResult;

export interface AssistInput { kind: AssistKind; question: string | null }

export function parseAssistInput(body: Record<string, unknown>): AssistInput {
  const kind = body.kind;
  if (typeof kind !== 'string' || !(ASSIST_KINDS as readonly string[]).includes(kind)) {
    throw invalid('Loại yêu cầu phải là summary, ask hoặc draft.', { kind: 'Loại không hợp lệ.' });
  }
  if (kind !== 'ask') return { kind: kind as AssistKind, question: null };
  const question = typeof body.question === 'string' ? body.question.trim() : '';
  if (question === '') throw invalid('Hãy nhập câu hỏi.', { question: 'Câu hỏi đang trống.' });
  if (question.length > QUESTION_MAX) throw invalid(`Câu hỏi tối đa ${QUESTION_MAX} ký tự.`, { question: `Tối đa ${QUESTION_MAX} ký tự.` });
  return { kind: 'ask', question };
}

const cut = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max)}…` : text);

/** The request's own data as the model sees it: no requester e-mail, no attachment contents, bounded in size. */
export function assistData(r: RequestDetail): string {
  const comments = r.comments.slice(-COMMENTS_SHOWN).map((c) => ({
    author: c.author, role: c.author_kind, internal: c.internal, at: c.created_at, kind: c.kind, body: cut(c.body, COMMENT_CHARS),
  }));
  const data = {
    code: requestCode(r.id), title: r.title, type: r.type, status: r.status, waiting_on: r.waiting_on, priority: r.priority,
    severity: r.severity, requester: r.requester_name, project: r.project_name, created_at: r.created_at, updated_at: r.updated_at,
    desired_date: r.desired_date, planned_date: r.planned_date,
    description: cut(r.description, FIELD_CHARS), business_reason: cut(r.business_reason, FIELD_CHARS),
    expected_behavior: cut(r.expected_behavior, FIELD_CHARS), acceptance_criteria: cut(r.acceptance_criteria, FIELD_CHARS),
    solution: cut(r.solution, FIELD_CHARS), result: cut(r.result, FIELD_CHARS), handoff_note: cut(r.handoff_note, FIELD_CHARS),
    tasks: r.tasks.map((t) => ({ title: cut(t.title, 200), status: t.status, note: cut(t.note, 300) })),
    comments,
  };
  return JSON.stringify(data).slice(0, INPUT_MAX_CHARS);
}

interface UsageState { day: string; spent: number; calls: Record<string, number> }

function parseUsage(raw: string | null, day: string): UsageState {
  const fresh: UsageState = { day, spent: 0, calls: {} };
  if (!raw) return fresh;
  try {
    const v = JSON.parse(raw) as UsageState;
    return v && v.day === day && typeof v.spent === 'number' && v.calls && typeof v.calls === 'object' ? v : fresh;
  } catch (error) {
    console.error(JSON.stringify({ event: 'request_assist_usage_unreadable', error: String(error) }));
    return fresh;
  }
}

/** Read-modify-write of the usage row with compare-and-set; `change` returns null to stop (nothing written). */
async function updateUsage(env: Env, day: string, change: (s: UsageState) => UsageState | null): Promise<UsageState | null> {
  for (let attempt = 0; attempt < STATE_ATTEMPTS; attempt += 1) {
    const raw = (await env.DB.prepare('SELECT value FROM settings WHERE key = ?').bind(USAGE_KEY).first<string>('value')) ?? null;
    const next = change(parseUsage(raw, day));
    if (!next) return null;
    if (await casSetting(env, USAGE_KEY, raw, JSON.stringify(next))) return next;
  }
  console.warn(JSON.stringify({ event: 'request_assist_usage_contended', attempts: STATE_ATTEMPTS }));
  return null;
}

const off = (reason: string): AssistOff => ({ ok: false, reason });

/** POST /api/requests/:id/assist. Staff only (owner, agent); a capture session is read only and may not call the model. */
export async function requestAssist(
  ctx: Ctx, id: number, body: Record<string, unknown>, client: OpsClient | null, now = Date.now(),
): Promise<AssistResult> {
  if (!isStaff(ctx) || ctx.actor.scope !== undefined) throw forbidden();
  const input = parseAssistInput(body);
  const request = await getRequest(ctx, id); // org scoping and 404 as for the detail page
  const { env } = ctx;
  if (!client) return off('Trợ lý AI chưa bật: hub chưa có khóa AI.');
  const day = vnDay(now);
  const who = ctx.actor.id;
  try {
    await assertAssistBudget(env, now);
  } catch (error) {
    if (!(error instanceof AppError)) throw error;
    console.warn(JSON.stringify({ event: 'request_assist_budget', code: error.code, message: error.message }));
    return off('Trợ lý AI tạm nghỉ (hết ngân sách AI hôm nay).');
  }
  let reason: string | null = null;
  const claimed = await updateUsage(env, day, (s) => {
    if (s.spent >= DAY_CAP_USD) { reason = 'Trợ lý AI tạm nghỉ (hết hạn mức của trợ lý hôm nay).'; return null; }
    if ((s.calls[who] ?? 0) >= CALL_LIMIT) { reason = `Hôm nay bạn đã hỏi trợ lý ${CALL_LIMIT} lần; mai hỏi tiếp.`; return null; }
    return { ...s, calls: { ...s.calls, [who]: (s.calls[who] ?? 0) + 1 } };
  });
  if (!claimed) return off(reason ?? 'Trợ lý AI đang bận, thử lại sau giây lát.');

  const jobRoute = route(env, 'assist.light');
  const { system, prompt } = requestAssistPrompt(input.kind, assistData(request), input.question);
  try {
    const response = await client.beta.messages.create({
      model: jobRoute.model, max_tokens: ASSIST_MAX_TOKENS, system, messages: [{ role: 'user', content: prompt }],
    });
    const usage = usageOf(jobRoute.model, response.usage);
    await recordUsage(env, 'assist', usage, jobRoute);
    await updateUsage(env, day, (s) => ({ ...s, spent: s.spent + usage.costUsd }));
    const text = response.stop_reason === 'refusal' ? '' : response.content.filter((b) => b.type === 'text').map((b) => String(b.text ?? '')).join('\n');
    const answer = parseAssistAnswer(text);
    console.info(JSON.stringify({
      event: 'request_assist', request: requestCode(id), kind: input.kind, model: jobRoute.model, stop: response.stop_reason,
      valid: answer !== null, cost: usage.costUsd,
    }));
    if (!answer) return off('Câu trả lời của AI không đọc được. Hãy thử lại.');
    return { ok: true, kind: input.kind, ...answer, model: jobRoute.model };
  } catch (error) {
    console.error(JSON.stringify({ event: 'request_assist_failed', request: requestCode(id), kind: input.kind, error: String(error) }));
    return off('Trợ lý AI không trả lời được. Hãy thử lại sau.');
  }
}
