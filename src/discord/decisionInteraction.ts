import { AppError, forbidden, type Env } from '../env';
import type { Ctx } from '../services/context';
import { answerDecision, closeDecision } from '../services/decisionAnswer';
import { loadDecision, type DecisionRow } from '../services/decisions';
import { decisionMessage, decisionModal, type DecisionPress } from './decisionCard';

/**
 * A press on a decision card (RT-0864): an option button, the multi-select, "Khác…" (opens the modal) or the modal's
 * text. The same message is edited to its collapsed "✓ Đã chọn" state (interaction response type 7), so answering adds
 * no message. A card whose question was already answered elsewhere collapses too. Signature and account checks happen
 * before this, in handleInteraction; answerDecision lets only the owner answer.
 */

export interface DecisionInteraction {
  data?: { values?: string[]; components?: Array<{ components: Array<{ custom_id: string; value: string }> }> };
}

const collapsed = (env: Env, row: DecisionRow): Response => Response.json({
  type: 7,
  data: {
    ...decisionMessage({
      id: row.id, requestId: row.request_id, ask: row.ask, status: row.status, tier: row.tier, tierReason: row.tier_reason,
      answer: row.answer, answeredBy: row.answered_by, publicUrl: env.PUBLIC_URL,
    }),
    content: '',
    allowed_mentions: { parse: [] },
  },
});

export async function handleDecisionPress(ctx: Ctx, interaction: DecisionInteraction, press: DecisionPress): Promise<Response> {
  if (ctx.actor.kind !== 'owner') throw forbidden('Chỉ chủ dự án trả lời câu hỏi quyết định này.');
  if (press.kind === 'other') {
    const row = await loadDecision(ctx.env, press.askId);
    if (row.status !== 'open') return collapsed(ctx.env, row);
    return Response.json(decisionModal(row.id, row.ask.header));
  }
  const answer = press.kind === 'option'
    ? { indexes: [press.index] }
    : press.kind === 'select'
      ? { indexes: (interaction.data?.values ?? []).map(Number) }
      : { text: interaction.data?.components?.[0]?.components[0]?.value ?? '' };
  try {
    const done = await answerDecision(ctx, press.askId, answer);
    return collapsed(ctx.env, done.ask);
  } catch (error) {
    if (error instanceof AppError && error.status === 409) {
      const row = await loadDecision(ctx.env, press.askId);
      return collapsed(ctx.env, row.status === 'open' ? await closeDecision(ctx, press.askId) : row);
    }
    throw error;
  }
}
