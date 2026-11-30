import type { Ctx } from './context';

/**
 * The comment recorded when the owner approves a request the pre-review flagged (ADR 0030): approval never waives
 * compliance, so the non-compliant parts are cut from the scope in writing and the compliant way is named. Null when the
 * latest reading found nothing.
 */
export async function approvalScope(ctx: Ctx, requestId: number): Promise<string | null> {
  const row = await ctx.env.DB.prepare(
    "SELECT compliance, compliance_note FROM triage WHERE request_id = ? AND state = 'ok' ORDER BY id DESC LIMIT 1",
  ).bind(requestId).first<{ compliance: string; compliance_note: string }>();
  if (!row || (row.compliance !== 'violation' && row.compliance !== 'concern')) return null;
  const note = (row.compliance_note ?? '').trim();
  const head = row.compliance === 'violation'
    ? 'Duyệt kèm điều kiện tuân thủ: phần vi phạm dưới đây bị loại khỏi phạm vi và sẽ không được làm, kể cả khi đã duyệt.'
    : 'Duyệt kèm điều kiện tuân thủ: điểm cần cân nhắc dưới đây phải được làm theo cách tuân thủ; phần nào không tuân thủ được sẽ bị loại khỏi phạm vi.';
  return [head, note || 'Chi tiết xem đánh giá tuân thủ của AI sơ duyệt.',
    'Nhóm làm sẽ thực hiện theo cách làm tuân thủ đã nêu và báo lại nếu cần thay đổi phạm vi.'].join('\n');
}
