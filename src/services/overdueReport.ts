import type { Env } from '../env';
import { requestCode } from '../shared';
import { CLOUD_HOLDER, NEEDS_IMAC, OVERDUE_ALERT_MS } from './cloudDispatch';
import { recordSkips, SKIP_LABELS, WAITING_CODE } from './dispatchSkips';
import { noProgressHolds } from './wakeHygiene';

/** Split out of cloudDispatch.ts (RT-1648, file size): the overdue scheduled work a standby round reports first. */
export interface Overdue { id: number; request: string; project: string; overdue_minutes: number; holder: string; claim_live: boolean; reason: 'held_by_machine' | 'held_by_cloud' | 'unclaimed';
  /** RT-0886: the first rule that keeps the dispatcher from handing it out ('queue' = none, it waits for a free session). */
  blocked_by: 'project_inactive' | 'no_github' | 'requires_imac' | 'wake_backoff' | 'queue' }

/**
 * Requests scheduled to wake that fell due more than OVERDUE_ALERT_MS ago and that no session has touched since (not
 * the ones waiting for the iMac), with who holds it (`reason`; a live machine lease is shown, RT-0392). Each is logged as `due_not_taken` so a request nobody takes is visible within one
 * cron round (RT-0360).
 */
export async function reportOverdue(env: Env, now: number): Promise<Overdue[]> {
  const { results } = await env.DB.prepare(
    `SELECT r.id, r.project_id, r.waiting_until, r.claimed_by, r.claim_until, r.requires_imac, p.active, p.github FROM requests r
      JOIN projects p ON p.id = r.project_id
      WHERE r.status = 'in_progress' AND r.waiting_on = 'scheduled' AND r.waiting_until <> '' AND r.waiting_until <= ?1
        AND r.waiting_note NOT LIKE ?2
        AND NOT EXISTS (SELECT 1 FROM cloud_passes cp WHERE cp.request_id = r.id
          AND COALESCE(cp.last_seen_at, cp.created_at) >= r.waiting_until)
      ORDER BY r.waiting_until, r.id LIMIT 50`,
  ).bind(new Date(now - OVERDUE_ALERT_MS).toISOString(), `${NEEDS_IMAC}%`)
    .all<{ id: number; project_id: string; waiting_until: string; claimed_by: string; claim_until: string; requires_imac: number; active: number; github: string }>();
  const at = new Date(now).toISOString();
  const resting = await noProgressHolds(env, results.map((row) => row.id), now); // RT-0904 rest, a deliberate hold
  const overdue = results.map((row): Overdue => {
    const live = row.claimed_by !== '' && row.claim_until > at;
    return {
      id: row.id, request: requestCode(row.id), project: row.project_id, holder: row.claimed_by,
      overdue_minutes: Math.floor((now - Date.parse(row.waiting_until)) / 60_000), claim_live: live,
      reason: !live ? 'unclaimed' : row.claimed_by === CLOUD_HOLDER ? 'held_by_cloud' : 'held_by_machine',
      blocked_by: row.active !== 1 ? 'project_inactive' : row.github === '' ? 'no_github' : row.requires_imac === 1 ? 'requires_imac' : resting.has(row.id) ? 'wake_backoff' : 'queue',
    };
  });
  for (const item of overdue) {
    console.warn(JSON.stringify({ event: 'due_not_taken', ...item }));
    // RT-1154: one line per overdue request saying why this round did not hand it out.
    const why = item.claim_live ? item.reason : item.blocked_by === 'queue' ? WAITING_CODE : item.blocked_by;
    console.info(JSON.stringify({ event: 'dispatch_skip', request: item.request, project: item.project, reason: why, label: SKIP_LABELS[why] ?? why,
      holder: item.holder, overdue_minutes: item.overdue_minutes }));
  }
  // RT-1122: the reason each one was not handed out this round (a live holder first, else the rule that blocks it).
  await recordSkips(env, overdue.map((item) => ({ id: item.id, reason: item.claim_live ? item.reason : item.blocked_by === 'queue' ? WAITING_CODE : item.blocked_by })), now)
    .catch((error: unknown) => console.error(JSON.stringify({ event: 'dispatch_skips_failed', error: String(error).slice(0, 200) })));
  return overdue;
}
