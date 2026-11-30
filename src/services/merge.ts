import { AppError, forbidden, invalid } from '../env';
import { FIELD_LABELS, PRIORITIES, PRIORITY_LABELS, SEVERITIES, STATUS_LABELS, requestCode, type Priority, type Status } from '../shared';
import { APPLIED, eventStmt, isStaff, stamp, type Ctx } from './context';
import { notify } from './notify';
import { getRequest, loadRow } from './requests';
import type { RequestDetail } from '../shared';

type Row = Record<string, unknown>;

/** A duplicate can be folded away only while nobody works on it. */
const DROPPABLE: readonly Status[] = ['submitted', 'needs_info', 'approved'];
/** The request that stays must still be open. */
const KEEPABLE: readonly Status[] = ['submitted', 'needs_info', 'approved', 'in_progress'];

const CONTENT = [
  'description', 'current_behavior', 'expected_behavior', 'steps_to_reproduce', 'acceptance_criteria', 'location',
  'environment', 'business_reason', 'affected_scope',
] as const;

const higher = <T extends string>(order: readonly T[], a: unknown, b: unknown): T | null => {
  const rank = (v: unknown) => order.indexOf(v as T);
  const best = Math.max(rank(a), rank(b));
  return best < 0 ? null : order[best]!;
};

/**
 * Which of two duplicates stays (ADR 0020): never fold away work that is under way; otherwise the one that covers
 * more problems keeps the other's content; on a tie, the older one.
 */
export function chooseKeeper(a: Row, b: Row, aCoversMore: boolean | null): { keep: Row; drop: Row } | null {
  const aOpen = KEEPABLE.includes(a.status as Status);
  const bOpen = KEEPABLE.includes(b.status as Status);
  const aDrop = DROPPABLE.includes(a.status as Status);
  const bDrop = DROPPABLE.includes(b.status as Status);
  if (aOpen && bDrop && (!aDrop || aCoversMore === true)) return { keep: a, drop: b };
  if (bOpen && aDrop && (!bDrop || aCoversMore === false)) return { keep: b, drop: a };
  if (aDrop && bDrop) return (a.id as number) < (b.id as number) ? { keep: a, drop: b } : { keep: b, drop: a };
  return null;
}

/** The dropped request's content, as a comment on the one that stays, so nothing the requester wrote is lost. */
function carriedText(drop: Row, reason: string): string {
  const lines = [`Gộp từ ${requestCode(drop.id as number)} (trùng nội dung): ${drop.title as string}`];
  if (reason) lines.push(`Lý do gộp: ${reason}`);
  for (const field of CONTENT) {
    const value = String(drop[field] ?? '').trim();
    if (value) lines.push('', `${FIELD_LABELS[field]}:`, value);
  }
  const body = lines.join('\n');
  return body.length > 4900 ? `${body.slice(0, 4900)}…` : body;
}

/**
 * Folds `dropId` into `keepId`: the dropped request is cancelled with a pointer to the kept one; its own files,
 * cost and open tasks move across, its content is carried over as a comment, and the kept request takes the higher
 * priority and severity of the two. One batch, guarded on both statuses, so a racing step leaves both untouched.
 */
export async function mergeInto(ctx: Ctx, dropId: number, keepId: number, reason: string): Promise<RequestDetail> {
  if (!isStaff(ctx)) throw forbidden();
  if (dropId === keepId) throw invalid('Không thể gộp một yêu cầu vào chính nó.');
  const note = reason.trim().slice(0, 1000);
  const [drop, keep] = [await loadRow(ctx, dropId), await loadRow(ctx, keepId)];
  if (drop.project_id !== keep.project_id) throw invalid('Chỉ gộp được hai yêu cầu cùng dự án.');
  if (!DROPPABLE.includes(drop.status as Status)) {
    throw new AppError(409, 'WRONG_STATUS', `${requestCode(dropId)} đang "${STATUS_LABELS[drop.status as Status]}": không gộp đi được.`);
  }
  if (!KEEPABLE.includes(keep.status as Status)) {
    throw new AppError(409, 'WRONG_STATUS', `${requestCode(keepId)} đang "${STATUS_LABELS[keep.status as Status]}": không nhận gộp được.`);
  }

  const at = stamp();
  const db = ctx.env.DB;
  const keepCode = requestCode(keepId);
  const dropCode = requestCode(dropId);
  const priority = higher(PRIORITIES, drop.priority, keep.priority) ?? keep.priority;
  const severity = keep.type === 'bug' ? higher(SEVERITIES, drop.severity, keep.severity) ?? keep.severity : keep.severity;
  // Every statement after the first runs only if both guarded updates applied.
  const both = `${APPLIED} AND EXISTS (SELECT 1 FROM requests WHERE id = ? AND updated_at = ?)`;
  const bothBinds = [dropId, at, keepId, at];
  const results = await db.batch([
    db.prepare(
      `UPDATE requests SET status = 'cancelled', merged_into = ?, closed_at = ?, updated_at = ?, decided_by = ?, decided_at = ?,
         decision_note = ?, waiting_on = '', waiting_note = '', waiting_until = '', waiting_options = '', waiting_blocked_by = NULL
       WHERE id = ? AND status = ?`,
    ).bind(keepId, at, at, ctx.actor.name, at, `Đã gộp vào ${keepCode}.${note ? ` ${note}` : ''}`, dropId, drop.status),
    db.prepare(`UPDATE requests SET priority = ?, severity = ?, updated_at = ? WHERE id = ? AND status = ? AND ${APPLIED}`)
      .bind(priority, severity, at, keepId, keep.status, dropId, at),
    db.prepare(`UPDATE attachments SET request_id = ? WHERE request_id = ? AND comment_id IS NULL AND draft = 0 AND ${both}`)
      .bind(keepId, dropId, ...bothBinds),
    db.prepare(`UPDATE work_logs SET request_id = ? WHERE request_id = ? AND ${both}`).bind(keepId, dropId, ...bothBinds),
    db.prepare(`UPDATE tasks SET request_id = ? WHERE request_id = ? AND status IN ('todo', 'doing') AND ${both}`)
      .bind(keepId, dropId, ...bothBinds),
    db.prepare(
      `INSERT INTO comments (request_id, author, author_kind, body, internal, source, kind, created_at)
       SELECT ?, ?, ?, ?, 0, ?, 'comment', ? WHERE ${both}`,
    ).bind(keepId, ctx.actor.name, ctx.actor.kind, carriedText(drop, note), ctx.actor.source, at, ...bothBinds),
    db.prepare(
      `INSERT INTO comments (request_id, author, author_kind, body, internal, source, kind, created_at)
       SELECT ?, ?, ?, ?, 0, ?, 'decision', ? WHERE ${both}`,
    ).bind(dropId, ctx.actor.name, ctx.actor.kind, `Yêu cầu này trùng với ${keepCode} nên đã được gộp vào đó; mọi trao đổi tiếp theo ở ${keepCode}.${note ? `\n${note}` : ''}`, ctx.actor.source, at, ...bothBinds),
    eventStmt(ctx, dropId, 'merged_into', `${STATUS_LABELS[drop.status as Status]} → Đã gộp vào ${keepCode}`, at, true),
    eventStmt(ctx, keepId, 'merged_from', `Nhận gộp ${dropCode}: ${String(drop.title)}`.slice(0, 300), at, true),
    // RT-0862: work parked on the dropped request now waits on the one that stays (the capability is built there), so
    // it is neither stuck on a cancelled blocker nor resumed as if the capability were done. The request that stays, if
    // it was itself waiting on the dropped one, has nothing left to wait for and goes back to the work queue now.
    db.prepare(
      `UPDATE requests SET waiting_blocked_by = ?, updated_at = ?
        WHERE waiting_blocked_by = ? AND id <> ? AND status = 'in_progress' AND waiting_on = 'hub' AND ${both}`,
    ).bind(keepId, at, dropId, keepId, ...bothBinds),
    db.prepare(
      `UPDATE requests SET waiting_on = 'scheduled', waiting_note = ?, waiting_until = ?, waiting_options = '', waiting_blocked_by = NULL
        WHERE id = ? AND waiting_blocked_by = ? AND status = 'in_progress' AND waiting_on = 'hub' AND ${both}`,
    ).bind(`${dropCode} đã gộp vào chính yêu cầu này: không còn gì để chờ, AI làm tiếp.`, at, keepId, dropId, ...bothBinds),
  ]);
  if ((results[0]?.meta.changes ?? 0) === 0 || (results[1]?.meta.changes ?? 0) === 0) {
    // The first update may have applied while the second lost a race: put the dropped request back.
    if ((results[0]?.meta.changes ?? 0) > 0) {
      await db.prepare(
        `UPDATE requests SET status = ?, merged_into = NULL, closed_at = NULL, decided_by = ?, decided_at = ?, decision_note = ?
         WHERE id = ? AND updated_at = ?`,
      ).bind(drop.status, drop.decided_by ?? null, drop.decided_at ?? null, drop.decision_note ?? '', dropId, at).run();
    }
    throw new AppError(409, 'CONFLICT', 'Một trong hai yêu cầu vừa được cập nhật. Tải lại rồi thử lại.');
  }
  console.info(JSON.stringify({ event: 'requests_merged', drop: dropId, keep: keepId, by: ctx.actor.id }));
  notify(ctx, dropId, `${ctx.actor.name}: gộp ${dropCode} vào ${keepCode}`, note || undefined);
  // A raised priority changes what the requester can expect, so it is a milestone e-mail (RT-0234); otherwise routine.
  const raised = priority !== keep.priority;
  notify(ctx, keepId, `${ctx.actor.name}: nhận gộp ${dropCode} vào ${keepCode}`,
    [String(drop.title), raised ? `Ưu tiên đổi: ${PRIORITY_LABELS[keep.priority as Priority]} → ${PRIORITY_LABELS[priority as Priority]}.` : ''].filter(Boolean).join('\n'),
    raised ? { level: 'milestone' } : { progress: true });
  return getRequest(ctx, keepId);
}
