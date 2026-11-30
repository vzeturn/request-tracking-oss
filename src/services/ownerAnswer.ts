import { AppError, invalid, type Actor, type Env } from '../env';
import { requestCode } from '../shared';
import type { Ctx } from './context';
import { answerDecision } from './decisionAnswer';
import { readAnswerLink } from './ownerAnswerLink';

/**
 * Answering an owner decision through a one-tap link (F3, RT-1537). The link was checked by readAnswerLink (flag,
 * signature, expiry, open ask); the answer then takes the same path as a tap on the Discord card or the web request
 * card (answerDecision): an owner comment "Chọn: …", the wait becomes due and the ask is marked answered, so the same
 * link can never answer twice.
 */

export interface LinkAnswer { request_id: number; code: string; ask_id: number; answer: string }

/** The owner as seen through a link: the configured owner address for the audit trail, marked as a link answer. */
function linkOwner(env: Env, askId: number): Actor {
  const email = (env.OWNER_EMAILS ?? '').split(',').map((part) => part.trim()).find(Boolean);
  return { kind: 'owner', id: email || `answer-link:${askId}`, name: 'Chủ dự án (link một chạm)', source: 'web' };
}

export async function answerByLink(
  env: Env, token: string, optionIndex: unknown, defer: (work: Promise<unknown>) => void, now: number = Date.now(),
): Promise<LinkAnswer> {
  const view = await readAnswerLink(env, token, now);
  if (typeof optionIndex !== 'number' || !Number.isInteger(optionIndex) || optionIndex < 0 || optionIndex >= view.options.length) {
    throw invalid('Phương án không hợp lệ.', { optionIndex: 'Chọn một trong các phương án được đưa ra.' });
  }
  const ctx: Ctx = { env, actor: linkOwner(env, view.ask_id), defer };
  try {
    const done = await answerDecision(ctx, view.ask_id, { indexes: [optionIndex] });
    console.info(JSON.stringify({ event: 'owner_answer_link_used', request: view.code, ask: view.ask_id, option: optionIndex }));
    return { request_id: view.request_id, code: requestCode(view.request_id), ask_id: view.ask_id, answer: done.answer };
  } catch (error) {
    console.warn(JSON.stringify({ event: 'owner_answer_link_refused', request: view.code, ask: view.ask_id, error: String(error) }));
    // Answered elsewhere between the check and the answer: the same refusal as a reused link.
    if (error instanceof AppError && error.status === 409) {
      throw new AppError(410, 'LINK_USED', 'Câu hỏi này vừa được trả lời nơi khác. Mỗi link chỉ dùng một lần.');
    }
    throw error;
  }
}
