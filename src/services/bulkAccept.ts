import { invalid } from '../env';
import { requestCode } from '../shared';
import { currentCheck } from './acceptGate';
import { scopedOrg, type Ctx } from './context';
import { act } from './workflow';

/**
 * RT-1353: the bulk acceptance queue. Each delivered request shows the state of the AI acceptance check of its current
 * delivery (corrections counted): "pass", "fail", "missing_evidence", "failed" (no verdict) or "none" (not checked).
 * Accepting rows whose check did not pass needs a separate confirmation per row (`confirm_ids`); a row without it is
 * skipped, never accepted by the bulk click. RT-1418: a confirmed row is still refused while a line of its check is not
 * met and has no waiver reason (the bulk click carries none); it is reported "blocked" with what is missing.
 */
export type AiState = 'pass' | 'fail' | 'missing_evidence' | 'failed' | 'none';
export interface QueueRow { id: number; code: string; title: string; delivered_at: string; ai_state: AiState; needs_confirm: boolean }
export interface BulkResult {
  id: number; code: string; outcome: 'accepted' | 'needs_confirm' | 'blocked' | 'failed'; ai_state: AiState; error?: string;
}

const MAX_BATCH = 100;

async function aiStateOf(ctx: Ctx, id: number): Promise<AiState> {
  return (await currentCheck(ctx.env, id)).state;
}

export async function acceptQueue(ctx: Ctx): Promise<QueueRow[]> {
  const org = scopedOrg(ctx);
  const rows = await ctx.env.DB.prepare(
    `SELECT r.id, r.title, COALESCE(r.delivered_at, '') AS delivered_at FROM requests r JOIN projects p ON p.id = r.project_id
     WHERE r.status = 'delivered' AND (? IS NULL OR p.org = ?) ORDER BY r.delivered_at LIMIT ${MAX_BATCH}`,
  ).bind(org, org).all<{ id: number; title: string; delivered_at: string }>();
  const out: QueueRow[] = [];
  for (const r of rows.results) {
    const ai_state = await aiStateOf(ctx, r.id);
    out.push({ id: r.id, code: requestCode(r.id), title: r.title, delivered_at: r.delivered_at, ai_state, needs_confirm: ai_state !== 'pass' });
  }
  return out;
}

export async function bulkAccept(ctx: Ctx, input: { ids?: unknown; confirm_ids?: unknown }): Promise<BulkResult[]> {
  const asIds = (v: unknown): number[] => (Array.isArray(v) ? v.map(Number).filter((n) => Number.isInteger(n) && n > 0) : []);
  const ids = [...new Set(asIds(input.ids))];
  if (ids.length === 0 || ids.length > MAX_BATCH) throw invalid('Chọn từ 1 đến ' + MAX_BATCH + ' yêu cầu để nghiệm thu.', { ids: 'Danh sách yêu cầu.' });
  const confirmed = new Set(asIds(input.confirm_ids));
  const out: BulkResult[] = [];
  for (const id of ids) {
    const ai_state = await aiStateOf(ctx, id);
    const base = { id, code: requestCode(id), ai_state };
    if (ai_state !== 'pass' && !confirmed.has(id)) { out.push({ ...base, outcome: 'needs_confirm' }); continue; }
    try {
      // The bulk note is no waiver: a reason per open line (or a partner confirmation) is given on the request itself.
      await act(ctx, id, 'accept', {
        note: ai_state === 'pass' ? '' : 'Nghiệm thu hàng loạt, đã xác nhận riêng vì kiểm AI: ' + ai_state,
        waiver_reason: '', partner_confirmation: '',
      });
      out.push({ ...base, outcome: 'accepted' });
    } catch (error) {
      const code = (error as { code?: unknown } | null)?.code;
      out.push({ ...base, outcome: code === 'INVALID' ? 'blocked' : 'failed', error: error instanceof Error ? error.message : String(error) });
    }
  }
  return out;
}
