import { forbidden, invalid, type Env } from '../env';
import { requestCode } from '../shared';
import { DEFAULT_TUNING, loadTuning, type DispatchTuning } from './dispatchTuning';

/**
 * Lead sessions that go quiet (RT-0882, on top of RT-0894). A batch whose sessions have not called the hub for
 * dispatch_tuning.batch_silent_minutes is abandoned by the 5-minute job: its requests go back to the queue, in one D1
 * transaction, with one log line per request (batch, request, minutes silent). Nothing is deleted, no project file is touched.
 *
 * A session reports unsaved changes (dirty) when it stops. A dirty batch is kept and reported, not released, until
 * dispatch_tuning.batch_dirty_hold_minutes of silence: the hold is bounded, so a wrong or stale dirty flag cannot pin a
 * request for ever. stop_reason keeps the FIRST reason written (the cause); dirty/dirty_note keep the LAST report.
 */
const MIN = 60_000;

export interface AbandonLimits { abandonMs: number; dirtyHoldMs: number }

/** The thresholds from a tuning; the dirty hold never ends before the abandon threshold. */
export function limitsOf(tuning: DispatchTuning): AbandonLimits {
  const abandon = tuning.batch_silent_minutes;
  return { abandonMs: abandon * MIN, dirtyHoldMs: Math.max(abandon, tuning.batch_dirty_hold_minutes) * MIN };
}

export const DEFAULT_LIMITS: AbandonLimits = limitsOf(DEFAULT_TUNING);

export async function abandonLimits(env: Env): Promise<AbandonLimits> {
  return limitsOf(await loadTuning(env));
}

/** The lead session ended (exit, interrupt or error): keeps why, and whether a checkout still holds unsaved changes. */
export async function recordBatchStop(
  env: Env, account: string, batchId: number, reason: string, dirty: boolean, dirtyNote: string, now: number,
): Promise<void> {
  if (!Number.isInteger(batchId) || batchId <= 0) throw invalid('batch_id must be a positive integer.');
  const batch = await env.DB.prepare('SELECT account FROM dispatch_batches WHERE id = ?').bind(batchId).first<{ account: string }>();
  if (!batch) throw invalid(`Batch ${batchId} does not exist.`);
  if (batch.account !== account) throw forbidden('That batch was handed to another account.');
  const at = new Date(now).toISOString();
  await env.DB.prepare(
    `UPDATE dispatch_batches SET
       stop_reason = CASE WHEN stop_reason = '' THEN ?1 ELSE stop_reason END,
       stopped_at = CASE WHEN stop_reason = '' THEN ?2 ELSE stopped_at END,
       dirty = ?3, dirty_note = ?4 WHERE id = ?5`,
  ).bind(reason.slice(0, 300), at, dirty ? 1 : 0, dirty ? dirtyNote.slice(0, 300) : '', batchId).run();
}

/**
 * Releases every request the batch still holds and marks the batch abandoned, all in one D1 batch (atomic: either the
 * batch is fully released and marked, or nothing changed). A request resumed with no schedule or on a schedule goes
 * back to the queue at once (RT-0886); one parked on a person (partner, owner, hub) keeps its wait and only loses the
 * dead lead's hold (RT-0894). Returns the released request ids.
 */
export async function abandonBatch(env: Env, batchId: number, now: number): Promise<number[]> {
  const at = new Date(now).toISOString();
  const db = env.DB;
  const held = (await db.prepare(
    `SELECT id, waiting_on FROM requests WHERE id IN (SELECT request_id FROM batch_items WHERE batch_id = ?1 AND active = 1)
       AND status = 'in_progress' AND claimed_by = 'cloud'`,
  ).bind(batchId).all<{ id: number; waiting_on: string }>()).results;
  if (held.length === 0) return [];
  const seen = await db.prepare(
    `SELECT MAX(COALESCE(p.last_seen_at, p.created_at)) AS at FROM batch_items i JOIN cloud_passes p ON p.request_id = i.request_id
      WHERE i.batch_id = ?1`,
  ).bind(batchId).first<{ at: string | null }>();
  const silent = seen?.at ? Math.round((now - Date.parse(seen.at.includes('T') ? seen.at : `${seen.at.replace(' ', 'T')}Z`)) / MIN) : 0;
  const statements = [];
  for (const { id: rid, waiting_on: waitingOn } of held) {
    const scheduled = waitingOn === '' || waitingOn === 'scheduled';
    const text = scheduled
      ? `Tự thu hồi: lô ${batchId}, phiên trưởng nhóm im ${silent} phút, trả ${requestCode(rid)} về hàng chờ.`
      : `Tự thu hồi: lô ${batchId}, phiên trưởng nhóm im ${silent} phút, nhả dấu giữ của lô; ${requestCode(rid)} vẫn chờ như cũ.`;
    statements.push(
      scheduled
        ? db.prepare(`UPDATE requests SET waiting_on = 'scheduled', waiting_until = ?1, claim_until = ?1, waiting_note = ?2, updated_at = ?1 WHERE id = ?3`).bind(at, text, rid)
        : db.prepare("UPDATE requests SET claimed_by = '', claim_until = '', claim_account = '' WHERE id = ? AND claimed_by = 'cloud'").bind(rid),
      db.prepare('UPDATE batch_items SET active = 0, released_at = ? WHERE request_id = ? AND active = 1').bind(at, rid),
      db.prepare('UPDATE cloud_passes SET revoked = 1 WHERE request_id = ?').bind(rid),
      db.prepare("INSERT INTO events (request_id, actor, actor_kind, kind, detail, created_at) VALUES (?, 'AI hub (tự kiểm tra)', 'agent', 'health_fix', ?, ?)")
        .bind(rid, text, at),
    );
  }
  // Last statement of the transaction: the batch is marked abandoned only together with the release above.
  statements.push(db.prepare(
    `UPDATE dispatch_batches SET abandoned_at = ?1,
       stop_reason = CASE WHEN stop_reason = '' THEN ?2 ELSE stop_reason END,
       stopped_at = CASE WHEN stop_reason = '' THEN ?1 ELSE stopped_at END WHERE id = ?3`,
  ).bind(at, `abandoned: lead session silent ${silent} min`, batchId));
  await db.batch(statements);
  for (const { id: rid, waiting_on: waitingOn } of held) {
    console.warn(JSON.stringify({ event: 'batch_abandoned', batch: batchId, request: requestCode(rid), silent_minutes: silent, waiting_on: waitingOn }));
  }
  return held.map((r) => r.id);
}
