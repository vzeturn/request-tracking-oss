import type { Env } from '../env';
import { requestCode } from '../shared';
import { CLOUD_HOLDER, DISPATCH_NOTE } from './cloudDispatch';
import { loadTuning } from './dispatchTuning';

/**
 * Wake hygiene (RT-0904, owner 2026-11-24). Two leaks of the cloud's routine wakes (about 30 an hour per account):
 *  - a session that saved its handoff and ended kept its claim for the whole stall window (30 minutes) before another
 *    session could go on; now the claim goes handoff_quiet_minutes after a handoff the session never followed up;
 *  - a request whose sessions keep ending without progress was woken again every round; after no_progress_wakes such
 *    releases in a row it rests no_progress_backoff_minutes, so the wakes go to work that moves.
 * Every value is in dispatch_tuning (set_dispatch_tuning), not here.
 */

/** Who releases claims of the cloud: the dispatcher (stall) and the self-check (orphan marks). */
export const RELEASERS = ['AI (điều phối dự phòng)', 'AI hub (tự kiểm tra)'];
/** Events that show a session moved the request on; a release before the latest of them no longer counts. */
export const PROGRESS_KINDS = [
  'task_added', 'task_updated', 'work_logged', 'action:deliver', 'evidence_signed', 'file_added', 'investigation', 'answered',
  'capability_supplied',
];
/** A call this soon after save_handoff still belongs to the handoff (the session's closing calls). */
const HANDOFF_SLACK_MS = 60_000;

interface HandedOff {
  id: number; handoff_at: string; claimed_at: string; claim_until: string; claim_account: string; waiting_on: string;
  waiting_until: string; session: string | null; seen: string | null;
}

/**
 * Lets go the claims of cloud sessions whose last word was save_handoff: still in progress (working or parked with the
 * dispatch note), the handoff made after the claim, and no call since. Parked requests fall due at once, so the next
 * round wakes a session for them. Returns the requests released.
 */
export async function releaseHandedOff(env: Env, now: number): Promise<number[]> {
  const tuning = await loadTuning(env);
  if (!tuning.release_on_handoff) return [];
  const at = new Date(now).toISOString();
  const quiet = tuning.handoff_quiet_minutes * 60_000;
  const { results } = await env.DB.prepare(
    `SELECT r.id, r.handoff_at, r.claimed_at, r.claim_until, COALESCE(r.claim_account, '') AS claim_account, r.waiting_on, r.waiting_until,
       MAX(cp.session) AS session, MAX(COALESCE(cp.last_seen_at, cp.created_at)) AS seen
       FROM requests r LEFT JOIN cloud_passes cp ON cp.request_id = r.id
      WHERE r.status = 'in_progress' AND r.claimed_by = ?1 AND r.claim_until > ?2
        AND COALESCE(r.handoff_at, '') <> '' AND r.handoff_at >= COALESCE(r.claimed_at, '') AND r.handoff_at <= ?3
        AND (r.waiting_on = '' OR (r.waiting_on = 'scheduled' AND r.waiting_note LIKE ?4))
      GROUP BY r.id ORDER BY r.handoff_at LIMIT 50`,
  ).bind(CLOUD_HOLDER, at, new Date(now - quiet).toISOString(), `${DISPATCH_NOTE}%`).all<HandedOff>();
  const released: number[] = [];
  for (const row of results) {
    const handoff = Date.parse(row.handoff_at);
    const seen = row.seen ? Date.parse(row.seen) : 0;
    if (seen > handoff + HANDOFF_SLACK_MS || now - Math.max(handoff, seen) < quiet) continue; // the session still works
    const done = await env.DB.prepare(
      `UPDATE requests SET claimed_by = '', claim_until = '', claim_account = '',
         waiting_until = CASE WHEN waiting_on = 'scheduled' THEN ?3 ELSE waiting_until END
       WHERE id = ?1 AND claimed_by = ?4 AND claim_until = ?2`,
    ).bind(row.id, row.claim_until, at, CLOUD_HOLDER).run();
    if (!(done.meta.changes ?? 0)) continue; // renewed or taken meanwhile
    const detail = `Phiên cloud đã lưu bàn giao lúc ${row.handoff_at} rồi dừng (account ${row.claim_account || 'không rõ'}, phiên ${row.session ?? 'không rõ'}, `
      + `gọi hub lần cuối ${row.seen ?? 'không rõ'}). Hub nhả quyền giữ ngay để phiên mới làm tiếp từ ghi chú bàn giao, không chờ hết hạn giữ.`;
    await env.DB.prepare("INSERT INTO events (request_id, actor, actor_kind, kind, detail, created_at) VALUES (?, ?, 'agent', 'claim_released', ?, ?)")
      .bind(row.id, RELEASERS[0], detail, at).run();
    console.info(JSON.stringify({ event: 'cloud_handoff_released', request: requestCode(row.id), account: row.claim_account, session: row.session, handoff_at: row.handoff_at }));
    released.push(row.id);
  }
  return released;
}

/**
 * The requests among `ids` resting after no_progress_wakes claim releases in a row with no progress between them, the
 * last one less than no_progress_backoff_minutes ago. Each is logged (`wake_backoff`) so the hold can be traced.
 */
export async function noProgressHolds(env: Env, ids: number[], now: number): Promise<Set<number>> {
  const tuning = await loadTuning(env);
  const held = new Set<number>();
  if (tuning.no_progress_wakes <= 0 || ids.length === 0) return held;
  const { results } = await env.DB.prepare(
    `SELECT e.request_id AS id, COUNT(*) AS n, MAX(e.created_at) AS last FROM events e
      WHERE e.kind = 'claim_released' AND e.request_id IN (SELECT value FROM json_each(?1))
        AND e.actor IN (SELECT value FROM json_each(?2))
        AND e.created_at > COALESCE((SELECT MAX(p.created_at) FROM events p WHERE p.request_id = e.request_id
          AND p.kind IN (SELECT value FROM json_each(?3))), '')
      GROUP BY e.request_id`,
  ).bind(JSON.stringify(ids), JSON.stringify(RELEASERS), JSON.stringify(PROGRESS_KINDS)).all<{ id: number; n: number; last: string }>();
  const backoff = tuning.no_progress_backoff_minutes * 60_000;
  for (const row of results) {
    if (row.n < tuning.no_progress_wakes || now - Date.parse(row.last) >= backoff) continue;
    held.add(row.id);
    console.warn(JSON.stringify({
      event: 'wake_backoff', request: requestCode(row.id), releases_without_progress: row.n, last_release: row.last,
      until: new Date(Date.parse(row.last) + backoff).toISOString(),
    }));
  }
  return held;
}
