import type { Env } from '../env';
import { KEPT } from './ownerWaits';

/**
 * Reads of the owner's acceptance waivers (RT-1473, ADR 0156). Kept apart from acceptWaiver.ts (which imports the gates)
 * so the gates can ask "is this waived" without an import cycle. A waiver counts for the delivery it was made on only.
 */

export interface WaiverRow { kind: 'ai_line' | 'partner_check'; line: number | null; criterion: string; reason: string; basis: string; actor: string; created_at: string }

/** Lines the owner's waiver may never cover: law, money, customer data, owner holds (owner mode keeps these too). */
const SENSITIVE_EXTRA = /(luật|pháp luật|nghị định|thông tư|gdpr|pdpd|bảo vệ dữ liệu|dữ liệu (khách|cá nhân)|customer data|personal data|\bpii\b|\btiền\b|thanh toán|payment|refund|hoàn tiền|hoá đơn|hóa đơn|invoice|\blegal\b|\blaw\b|\bbilling\b)/i;

export const sensitiveText = (text: string): boolean => KEPT.test(text) || SENSITIVE_EXTRA.test(text);

export async function waiversOf(env: Env, requestId: number): Promise<WaiverRow[]> {
  const { results } = await env.DB.prepare(
    `SELECT w.kind, w.line, w.criterion, w.reason, w.basis, w.actor, w.created_at FROM acceptance_waivers w
       JOIN requests r ON r.id = w.request_id AND w.delivered_at = r.delivered_at
      WHERE w.request_id = ? ORDER BY w.id`,
  ).bind(requestId).all<WaiverRow>();
  return results;
}

export async function partnerWaived(env: Env, requestId: number): Promise<boolean> {
  return (await waiversOf(env, requestId)).some((w) => w.kind === 'partner_check');
}

const BASIS_LABEL: Record<string, string> = { owner_actor: 'chủ dự án trực tiếp', owner_mode: 'chế độ chủ dự án của AI còn hạn', owner_comment: 'bình luận chấp nhận của chủ dự án' };

/** Plain text naming every waived line of the current delivery ('' when none), for the verification, the accept note and the comment. */
export async function waiverNote(env: Env, requestId: number): Promise<string> {
  const rows = await waiversOf(env, requestId);
  if (rows.length === 0) return '';
  const lines = rows.map((w) => `- ${w.kind === 'partner_check' ? 'Phần cần kiểm tra tại chỗ (partner_check)' : `Dòng ${w.line} (${w.criterion.slice(0, 120)})`}: miễn trừ — ${w.reason} [căn cứ: ${BASIS_LABEL[w.basis] ?? w.basis}; ${w.actor}]`);
  return `Dòng được miễn trừ (không có bằng chứng, chủ dự án chấp nhận):\n${lines.join('\n')}`;
}
