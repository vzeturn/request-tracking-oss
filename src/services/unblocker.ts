import { forbidden, invalid, nowIso } from '../env';
import type { RequestDetail } from '../shared';
import { eventStmt, type Ctx } from './context';
import { notify } from './notify';
import { getRequest, loadRow } from './requests';

/**
 * "Gỡ chặn" (RT-0561, ADR 0082). A request marked unblocker unblocks other work (a permission grant, a missing tool, a
 * request another one is parked on): the cloud dispatcher and the iMac watcher take it before everything else, urgent
 * work included, and the watcher's capacity gate never defers it. The hub marks it by itself (a grant the AI files, any
 * open request another one waits on); the owner ticks or clears it on the request page or through MCP set_unblocker. A
 * mark the owner cleared stays cleared: the hub never re-marks that request.
 */

/** Detail of the owner's "clear" event; the automatic mark skips a request that has one. */
const CLEARED = 'unblocker:off';

/** Mark `id` unblocker unless it already is, is closed, or the owner cleared it. True when it changed. */
export async function markUnblocker(ctx: Ctx, id: number, why: string): Promise<boolean> {
  const at = nowIso();
  const done = await ctx.env.DB.batch([
    ctx.env.DB.prepare(
      `UPDATE requests SET unblocker = 1, updated_at = ?
       WHERE id = ? AND unblocker = 0 AND status NOT IN ('delivered', 'accepted', 'rejected', 'cancelled')
         AND NOT EXISTS (SELECT 1 FROM events e WHERE e.request_id = requests.id AND e.kind = 'content_edited' AND e.detail = ?)`,
    ).bind(at, id, CLEARED),
  ]);
  if ((done[0]?.meta.changes ?? 0) === 0) return false;
  await eventStmt(ctx, id, 'unblocker_marked', why.slice(0, 500), at).run();
  return true;
}

/** The owner (or an AI session on work it holds) ticks or clears "Gỡ chặn". */
export async function setUnblocker(ctx: Ctx, id: number, raw: unknown): Promise<RequestDetail> {
  if (ctx.actor.kind !== 'owner' && ctx.actor.kind !== 'agent') throw forbidden();
  const row = await loadRow(ctx, id);
  const value = raw && typeof raw === 'object' ? (raw as Record<string, unknown>).unblocker : undefined;
  if (typeof value !== 'boolean') throw invalid('Chọn có hay không.', { unblocker: 'Chọn có hay không.' });
  if ((Number(row.unblocker ?? 0) === 1) === value) return getRequest(ctx, id);
  const now = nowIso();
  await ctx.env.DB.batch([
    ctx.env.DB.prepare('UPDATE requests SET unblocker = ?, updated_at = ? WHERE id = ?').bind(value ? 1 : 0, now, id),
    eventStmt(ctx, id, 'content_edited', value ? 'unblocker:on' : CLEARED, now),
  ]);
  notify(ctx, id, value ? 'Yêu cầu được đánh dấu Gỡ chặn: làm ngay trước mọi việc' : 'Yêu cầu bỏ dấu Gỡ chặn', undefined, { level: 'routine' });
  return getRequest(ctx, id);
}
