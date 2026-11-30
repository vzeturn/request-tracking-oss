import { aiAnomalyFindings } from './aiAnomaly';
import { cloudCostFindings } from './cloudCostGuard';
import { projectCostFindings } from './projectCostCap';
import { diagnoseHealth, triageHealth, type HealthVerdict } from '../ai/healthCheck';
import type { OpsClient } from '../ai/opsAgent';
import type { UsageRecord } from '../ai/usage';
import type { Env } from '../env';
import { requestCode } from '../shared';
import { fileProposal } from './aiLoop';
import { dailyBudget, recordUsage } from './aiusage';
import { confirmPending, loadPending, savePending, type PendingFix } from './healthFixConfirm';
import { abandonBatch, DEFAULT_LIMITS, limitsOf, type AbandonLimits } from './batchAbandon';
import { DISPATCH_NOTE, liveSessions, NEEDS_IMAC } from './cloudDispatch';
import type { Send } from './fleet';
import { loadTuning } from './dispatchTuning';
import { loadSkips, skipDetail, type SkipInfo } from './dispatchSkips';
import { holdersText, loadHolders, type HoldersSnapshot } from './sessionHolders';
import { noProgressHolds } from './wakeHygiene';
import { getSetting, setSetting } from './settings';
import { refreshRuntime } from './sessionRuntime';
import { CONFLICT_PREFIX, isParked } from './workScopes';
import { knowledgeText, loadKnowledgeRows, newKnowledgeFindings, probeKnowledge } from './knowledgeHealth';

/**
 * The hub checks itself every 30 minutes (RT-0357, ADR 0060). Deterministic probes find work that sits still although
 * nothing holds it (an answered request no session takes, a hub wait whose blocker is done, a cloud session gone silent
 * behind its lease, a failing cron job); the safe ones are fixed on the spot. Then a cheap model (Haiku) reads the
 * findings and a snapshot; when it sees a problem, or a serious finding could not be fixed, or one persists across two
 * checks, a stronger model (Sonnet) diagnoses it and files a fix request the pre-review approves itself.
 */

export const HEALTH_SLOT_MS = 30 * 60_000;
const MIN = 60_000;
/** An answered request no session took after this long. */
const ANSWER_GRACE_MS = 10 * MIN;
/** A hub wait with neither blocker nor open need, untouched this long. */
const HUB_IDLE_MS = 30 * MIN;
/** A cloud session whose pass has been silent this long has gone (its brief asks it to call in every few minutes). */
const SESSION_DEAD_MS = 60 * MIN;
const ORPHAN_MS = 2 * 3600_000;
/** A blocker with no live lease, untouched this long, is not being worked on, so waiting on it is waiting on nobody. */
const BLOCKER_STALLED_MS = 90 * MIN;
/** A hub wait with no blocker, even with an open need, untouched this long is not moving: nothing else will wake it (RT-1206). */
const HUB_WAIT_STALE_MS = 60 * MIN;
/** A request of a live batch its lead session has not touched this long since the grant goes back to the queue. */
const BATCH_ITEM_IDLE_MS = 2 * 3600_000;
const APPROVED_IDLE_MS = 3 * 3600_000;
/** An approved high/urgent bug (an incident or an ops alert) nobody started this long is an error left unhandled (RT-0504). */
const INCIDENT_IDLE_MS = 45 * MIN;
/** Escalations (stronger-model diagnoses, each may file one fix request) per Vietnam day. */
export const MAX_ESCALATIONS_PER_DAY = 3;
const JOB_FAILURES_KEY = 'job_failures';
const JOB_FAILURES_KEPT = 30;
const BLOCKER_DONE = ['delivered', 'accepted', 'rejected', 'cancelled'];

export type Severity = 'high' | 'medium' | 'low';
/** `fixing`: a fix was applied this round but a later round has not yet seen the request taken again (RT-1154). */
export interface Finding { key: string; severity: Severity; title: string; detail: string; fixed: boolean; fixing?: boolean }

export interface HealthRow {
  id: number; project_id: string; status: string; title: string;
  /** Kind and urgency, so an incident left unstarted is raised sooner and louder (RT-0504). */
  type?: string; priority?: string; waiting_on: string; waiting_note: string; waiting_until: string;
  waiting_blocked_by: number | null; claimed_by: string; claim_until: string; updated_at: string;
  /** When the holder set the hold, renewed it last, and last checked in (RT-0387). */
  claimed_at: string; claim_renewed_at: string; holder_seen_at: string | null;
  blocker_status: string | null; pass_seen: string | null; open_needs: number;
  /** The blocker's own lease and last sign of life, so a wait on a blocker that itself stalled can be released. */
  blocker_claimed_by: string | null; blocker_claim_until: string | null; blocker_updated_at: string | null;
  /** The blocker's own wait, so a file-conflict wait on a blocker that parked for long is released (RT-0503). */
  blocker_waiting_on?: string | null; blocker_waiting_until?: string | null;
  /** The lead-session batch the request is in (RT-0362), the latest call of any of its passes, and when it was granted. */
  batch_id: number | null; batch_seen: string | null; batch_at: string | null;
  /** The batch's last dirty report (RT-0882): unsaved changes in a checkout when the lead session stopped. */
  batch_dirty?: number | null; batch_dirty_note?: string | null;
}
export interface JobFailure { job: string; error: string; at: string }

/** ISO or SQLite ("YYYY-MM-DD HH:MM:SS", UTC) time in ms; 0 when empty or unreadable. */
export function ms(value: string | null | undefined): number {
  if (!value) return 0;
  const iso = /^\d{4}-\d\d-\d\d \d/.test(value) ? `${value.replace(' ', 'T')}Z` : value;
  const parsed = Date.parse(iso);
  return Number.isNaN(parsed) ? 0 : parsed;
}

const code = (row: HealthRow): string => `${requestCode(row.id)} (${row.project_id})`;

/**
 * True when the request this one waits on has itself stopped moving: still open, but no live lease and untouched for
 * longer than a session would ever go quiet. Waiting on such a blocker never ends on its own (RT-0393).
 */
function blockerStalled(row: HealthRow, now: number): boolean {
  if (row.blocker_status !== 'in_progress' && row.blocker_status !== 'approved') return false;
  const leaseLive = (row.blocker_claimed_by ?? '') !== '' && ms(row.blocker_claim_until) > now;
  return !leaseLive && now - ms(row.blocker_updated_at) > BLOCKER_STALLED_MS;
}
const ago = (now: number, at: string): string => `${Math.round((now - ms(at)) / MIN)} phút`;

const parkedByDispatchNote = (note: string): boolean => note.startsWith(DISPATCH_NOTE);

/** RT-1648: skip reasons about seats or accounts, whose finding shows the seats, the eligible caps and who was left out. */
const SEAT_REASONS = new Set(['no_free_session', 'no_room', 'cap_full', 'no_lane_account', 'queued_behind', 'no_slots', 'fires_spent']);

/** RT-1250: the sessions holding the seats, appended to an overdue finding the dispatcher skipped for lack of a free session. */
function holdersFor(skip: SkipInfo | undefined, holders: HoldersSnapshot | null): string {
  return skip && SEAT_REASONS.has(skip.reason) && holders ? ` ${holdersText(holders)}` : '';
}

/** RT-1448: the dispatcher skipped the request only because the owner switched cloud intake off, so an iMac session takes it. */
const cloudOffOnly = (skip: SkipInfo | undefined): boolean => skip?.reason === 'cloud_off';

/** Every finding the probes see in this snapshot; `fixed` is set later by `fixFindings`. Pure, for tests. */
export function probe(
  rows: HealthRow[], failures: JobFailure[], now: number, limits: AbandonLimits = DEFAULT_LIMITS, resting: ReadonlySet<number> = new Set(),
  skips: ReadonlyMap<number, SkipInfo> = new Map(), lastRound = '', holders: HoldersSnapshot | null = null,
): Finding[] {
  const found: Finding[] = [];
  const add = (key: string, severity: Severity, title: string, detail: string): void => {
    found.push({ key, severity, title, detail, fixed: false });
  };
  const stuckBatches = new Set<number>();
  for (const row of rows) {
    if (row.batch_id === null || row.claimed_by !== 'cloud' || row.status !== 'in_progress') continue;
    const silentFor = now - ms(row.batch_seen);
    const batchSilent = silentFor > limits.abandonMs;
    if (batchSilent && !stuckBatches.has(row.batch_id)) {
      stuckBatches.add(row.batch_id);
      const items = rows.filter((r) => r.batch_id === row.batch_id && r.claimed_by === 'cloud' && r.status === 'in_progress');
      const held = items.map((r) => requestCode(r.id)).join(', ');
      if (row.batch_dirty && silentFor <= limits.dirtyHoldMs) {
        // Unsaved changes: not released, reported on its own; released anyway once the bounded hold runs out.
        add(`batch_dirty:${row.batch_id}`, 'medium', `Lô ${row.batch_id} (${row.project_id}) im ${ago(now, row.batch_seen ?? '')} nhưng còn thay đổi chưa lưu`,
          `Giữ lại ${held}: ${row.batch_dirty_note || 'không rõ thư mục'}. Tự nhả sau ${Math.round(limits.dirtyHoldMs / MIN)} phút im lặng.`);
      } else {
        add(`batch_stuck:${row.batch_id}`, 'medium', `Lô ${row.batch_id} (${row.project_id}) của phiên trưởng nhóm im lặng ${ago(now, row.batch_seen ?? '')}`,
          `Còn giữ: ${held}.`);
      }
    } else if (!batchSilent && ms(row.pass_seen) <= ms(row.batch_at) && now - ms(row.batch_at) > BATCH_ITEM_IDLE_MS) {
      add(`batch_item_idle:${row.id}`, 'medium', `${code(row)} trong lô ${row.batch_id} chưa được động tới sau ${ago(now, row.batch_at ?? '')}`,
        'Phiên trưởng nhóm vẫn chạy nhưng không làm yêu cầu này; trả về hàng chờ cho phiên khác.');
    }
  }
  for (const row of rows) {
    const inBatch = row.batch_id !== null;
    const claimLive = ms(row.claim_until) > now && row.claimed_by !== '';
    if (row.status === 'in_progress' && row.waiting_on === 'hub') {
      if (row.waiting_blocked_by !== null && row.blocker_status && BLOCKER_DONE.includes(row.blocker_status)) {
        add(`hub_blocker_done:${row.id}`, 'high', `${code(row)} chờ hub dù ${requestCode(row.waiting_blocked_by)} đã ${row.blocker_status}`,
          'Phần đang chờ đã xong nhưng yêu cầu chưa được trả về hàng làm.');
      } else if (row.waiting_blocked_by !== null && blockerStalled(row, now)) {
        // A wait on a directory conflict (CONFLICT_PREFIX) only holds while the blocker is really being worked on. Once
        // the blocker's own lease has run out and nothing has touched it, both requests sit still for good (RT-0393).
        add(`hub_blocker_stalled:${row.id}`, 'high', `${code(row)} chờ ${requestCode(row.waiting_blocked_by)} nhưng chính nó cũng đang treo`,
          `Yêu cầu chặn không còn phiên nào giữ (${row.blocker_claimed_by || 'không ai'}, hết hạn ${row.blocker_claim_until || 'không có'})`
          + ` và im từ ${row.blocker_updated_at ?? 'không rõ'}. Trả về hàng làm để phiên sau nhận.`);
      } else if (row.waiting_blocked_by !== null && row.waiting_note.startsWith(CONFLICT_PREFIX)
        && isParked(row.blocker_waiting_on, row.blocker_waiting_until, now)) {
        // A file-conflict wait holds only while the blocker is about to edit those files. A blocker waiting on a person,
        // on the hub or scheduled hours away (observing after merge) edits nothing meanwhile (RT-0503).
        add(`hub_blocker_parked:${row.id}`, 'high', `${code(row)} chờ ${requestCode(row.waiting_blocked_by)} đang tạm dừng dài`,
          `Yêu cầu chặn đang chờ ${row.blocker_waiting_on ?? ''}${row.blocker_waiting_until ? ` đến ${row.blocker_waiting_until}` : ''}, không sửa tệp nào. Trả về hàng làm.`);
      } else if (row.waiting_blocked_by === null && row.open_needs === 0 && !row.waiting_note.startsWith(CONFLICT_PREFIX)
        && now - ms(row.updated_at) > HUB_IDLE_MS) {
        add(`hub_no_need:${row.id}`, 'medium', `${code(row)} chờ hub ${ago(now, row.updated_at)} mà không chờ gì`,
          `Không có yêu cầu chặn, không có năng lực nào đang thiếu. Ghi chú: ${row.waiting_note.slice(0, 160)}`);
      } else if (row.waiting_blocked_by === null && row.open_needs > 0 && !row.waiting_note.startsWith(CONFLICT_PREFIX)
        && !claimLive && now - ms(row.updated_at) > HUB_WAIT_STALE_MS) {
        // RT-1206: a hub wait kept alive by an open need nobody answers is the blocker other requests wait on for good.
        add(`hub_wait_stale:${row.id}`, 'medium', `${code(row)} chờ hub ${ago(now, row.updated_at)} không có người giữ`,
          `Còn ${row.open_needs} nhu cầu mở nhưng yêu cầu im quá ${HUB_WAIT_STALE_MS / MIN} phút. Trả về hàng làm để phiên sau nhận.`);
      }
    }
    if (row.status === 'in_progress' && row.waiting_on === 'scheduled') {
      const due = ms(row.waiting_until);
      const parkedByDispatch = row.claimed_by === 'cloud' && due > now && row.waiting_note.startsWith(DISPATCH_NOTE);
      // The dispatch's own "working" schedule running out is a silent session the dispatcher re-takes by itself (RT-0560).
      if (due > 0 && due <= now - ANSWER_GRACE_MS && !row.waiting_note.includes(NEEDS_IMAC) && !parkedByDispatchNote(row.waiting_note)
        && ms(row.pass_seen) < due && resting.has(row.id) && !claimLive) {
        // RT-0886: resting by design after repeated releases without progress (wake_backoff, RT-0904): said so, not an alarm.
        add(`wake_backoff:${row.id}`, 'low', `${code(row)} đến hạn ${ago(now, row.waiting_until)} nhưng đang nghỉ do nhiều lần nhả không tiến triển`,
          'Dispatcher cố ý chưa đánh thức (no_progress_wakes / no_progress_backoff_minutes); xem log wake_backoff.');
      } else if (due > 0 && due <= now - ANSWER_GRACE_MS && !row.waiting_note.includes(NEEDS_IMAC) && !parkedByDispatchNote(row.waiting_note)
        && ms(row.pass_seen) < due) {
        // A live claim blocks the answer (serious at once); a free one only waits for a dispatch slot, so it counts once it lasts.
        // RT-1448: held back only by the owner's cloud_dispatch_off, the iMac takes it (late_work, RT-1437): advisory, not an alarm.
        add(`answer_not_taken:${row.id}`, cloudOffOnly(skips.get(row.id)) ? 'low' : claimLive ? 'high' : 'medium', `${code(row)} đến hạn làm tiếp ${ago(now, row.waiting_until)} mà chưa phiên nào nhận`,
          `Người giữ: ${row.claimed_by || 'không ai'}${claimLive ? ` tới ${row.claim_until}` : ''}; đặt giữ lúc ${row.claimed_at || 'không rõ'}, `
            + `gia hạn gần nhất ${row.claim_renewed_at || 'không rõ'}, máy hoạt động lần cuối ${row.holder_seen_at || 'không rõ'}, lần ghi cuối trên yêu cầu ${row.updated_at}. `
            + skipDetail(skips.get(row.id), lastRound) + holdersFor(skips.get(row.id), holders));
      } else if (parkedByDispatch && !inBatch && now - ms(row.pass_seen) > SESSION_DEAD_MS) {
        // Since RT-0560 the dispatch schedule ends STALL_MINUTES after the last call, so this only catches parks made before it.
        add(`cloud_session_dead:${row.id}`, 'medium', `${code(row)}: phiên cloud im lặng ${row.pass_seen ? ago(now, row.pass_seen) : 'từ đầu'}`,
          `Phiên đã mất nhưng lịch giữ chỗ tới ${row.waiting_until}; không ai làm tiếp tới lúc đó.`);
      }
    }
    if (row.status === 'in_progress' && row.waiting_on === '' && !claimLive && now - ms(row.updated_at) > ORPHAN_MS) {
      add(`orphan:${row.id}`, 'medium', `${code(row)} đang làm nhưng không ai giữ, im ${ago(now, row.updated_at)}`, row.title.slice(0, 160));
    }
    const incident = row.type === 'bug' && (row.priority === 'high' || row.priority === 'urgent');
    if (row.status === 'approved' && !claimLive && incident && now - ms(row.updated_at) > INCIDENT_IDLE_MS) {
      add(`incident_idle:${row.id}`, cloudOffOnly(skips.get(row.id)) ? 'low' : 'high', `Sự cố ${code(row)} đã duyệt ${ago(now, row.updated_at)} chưa phiên nào nhận`,
        `${row.project_id}: ${row.title.slice(0, 160)}. Lỗi không được để tồn đọng: hub cần giao ngay cho một phiên.`);
    } else if (row.status === 'approved' && !claimLive && now - ms(row.updated_at) > APPROVED_IDLE_MS) {
      add(`approved_idle:${row.id}`, 'low', `${code(row)} đã duyệt ${ago(now, row.updated_at)} chưa ai bắt đầu`, row.title.slice(0, 160));
    }
  }
  const recent = failures.filter((f) => now - ms(f.at) <= HEALTH_SLOT_MS + 5 * MIN);
  for (const job of new Set(recent.map((f) => f.job))) {
    const of = recent.filter((f) => f.job === job);
    add(`job_failed:${job}`, of.length >= 2 ? 'high' : 'medium', `Job lịch "${job}" lỗi ${of.length} lần trong 35 phút`,
      (of.at(-1)?.error ?? "").slice(0, 300));
  }
  return found;
}

/** Applies the fixes that cannot do harm: each only hands a stuck request back to the dispatcher. Marks what it fixed. */
async function fixFindings(env: Env, findings: Finding[], now: number): Promise<PendingFix[]> {
  const applied: PendingFix[] = [];
  const mark = (finding: Finding, ids: number[]): void => {
    finding.fixing = true; // RT-1154: "đã tự sửa" only after a later round confirms it
    applied.push({ key: finding.key, title: finding.title, ids, at });
  };
  const at = new Date(now).toISOString();
  const db = env.DB;
  for (const finding of findings) {
    const [kind, raw] = finding.key.split(':');
    const id = Number(raw);
    let sql = '';
    let detail = '';
    if (kind === 'hub_blocker_done' || kind === 'hub_no_need' || kind === 'hub_wait_stale' || kind === 'hub_blocker_stalled' || kind === 'hub_blocker_parked') {
      sql = `UPDATE requests SET waiting_on = 'scheduled', waiting_note = ?2, waiting_until = ?1, waiting_options = '', waiting_blocked_by = NULL,
        updated_at = ?1 WHERE id = ?3 AND status = 'in_progress' AND waiting_on = 'hub'`;
      detail = kind === 'hub_blocker_stalled'
        ? 'Tự kiểm tra sức khoẻ: yêu cầu chặn cũng đang treo, không chờ nữa, trả về hàng làm tiếp.'
        : kind === 'hub_blocker_parked'
        ? 'Tự kiểm tra sức khoẻ: yêu cầu chặn đang tạm dừng dài, không giữ tệp nữa, trả về hàng làm tiếp.'
        : kind === 'hub_wait_stale'
        ? 'Tự kiểm tra sức khoẻ: chờ hub quá lâu mà không ai giữ, trả về hàng làm để phiên sau nhận.'
        : 'Tự kiểm tra sức khoẻ: không còn gì để chờ, trả về hàng làm tiếp.';
    } else if (kind === 'orphan') {
      // The lease has already run out, so this only clears the holder's name: a session still running keeps its own
      // claim alive by renewing it, and a renewed claim fails this WHERE. Without it the dispatcher's PARKED and
      // claim checks keep reading a dead holder and nobody ever picks the request up again (RT-0393).
      sql = `UPDATE requests SET claimed_by = '', claim_until = '', claim_account = '', waiting_on = 'scheduled', waiting_note = ?2, waiting_until = ?1,
        updated_at = ?1 WHERE id = ?3 AND status = 'in_progress' AND waiting_on = '' AND (claim_until <= ?1 OR claim_until = '')`;
      detail = 'Tự kiểm tra sức khoẻ: không ai giữ và không chờ gì, nhả hẳn quyền giữ để phiên sau nhận ngay.';
    } else if (kind === 'cloud_session_dead') {
      sql = `UPDATE requests SET waiting_until = ?1, claim_until = ?1, waiting_note = ?2, updated_at = ?1
        WHERE id = ?3 AND status = 'in_progress' AND waiting_on = 'scheduled' AND claimed_by = 'cloud'`;
      detail = 'Tự kiểm tra sức khoẻ: phiên cloud đã im, nhả chỗ để phiên khác nhận ngay.';
    } else if (kind === 'batch_stuck') {
      // RT-0882: one atomic release of the whole batch (see batchAbandon), one log line per request.
      const released = await abandonBatch(env, id, now);
      if (released.length > 0) mark(finding, released);
      continue;
    } else if (kind === 'batch_item_idle') {
      const text = 'Tự kiểm tra sức khoẻ: phiên trưởng nhóm không làm yêu cầu này, trả về hàng chờ.';
      const held = (await db.prepare("SELECT id, waiting_on FROM requests WHERE id = ?1 AND status = 'in_progress' AND claimed_by = 'cloud'")
        .bind(id).all<{ id: number; waiting_on: string }>()).results;
      if (held.length === 0) continue;
      for (const { id: rid, waiting_on: waitingOn } of held) {
        const scheduled = waitingOn === '' || waitingOn === 'scheduled';
        // One atomic batch per request: the hold, the batch slot, the pass and the log line go together or not at all.
        await db.batch([
          scheduled
            // RT-0886: a request resumed with no schedule (waiting_on '') kept its claim forever; both states are released.
            ? db.prepare(`UPDATE requests SET waiting_on = 'scheduled', waiting_until = ?1, claim_until = ?1, waiting_note = ?2, updated_at = ?1 WHERE id = ?3`).bind(at, text, rid)
            // RT-0894: a request parked on a person (partner, owner, hub) keeps its wait; only the lead's hold and batch slot go.
            : db.prepare("UPDATE requests SET claimed_by = '', claim_until = '', claim_account = '' WHERE id = ? AND claimed_by = 'cloud'").bind(rid),
          db.prepare('UPDATE batch_items SET active = 0, released_at = ? WHERE request_id = ? AND active = 1').bind(at, rid),
          db.prepare('UPDATE cloud_passes SET revoked = 1 WHERE request_id = ?').bind(rid),
          db.prepare("INSERT INTO events (request_id, actor, actor_kind, kind, detail, created_at) VALUES (?, 'AI hub (tự kiểm tra)', 'agent', 'health_fix', ?, ?)")
            .bind(rid, scheduled ? text : 'Tự kiểm tra sức khoẻ: phiên trưởng nhóm không làm yêu cầu này, nhả dấu giữ của lô; yêu cầu vẫn chờ như cũ.', at),
        ]);
        console.warn(JSON.stringify({ event: 'batch_claim_released', request: requestCode(rid), kind, waiting_on: waitingOn, reason: 'item_idle' }));
      }
      mark(finding, held.map((h) => h.id));
      continue;
    } else if (kind === 'answer_not_taken') {
      // Only a cloud claim is released: a machine's claim belongs to a session that may still be running.
      sql = `UPDATE requests SET claim_until = ?1 WHERE id = ?3 AND status = 'in_progress' AND waiting_on = 'scheduled'
        AND claimed_by = 'cloud' AND claim_until > ?1`;
      detail = 'Tự kiểm tra sức khoẻ: nhả quyền giữ của phiên cloud cũ để câu trả lời được nhận ngay.';
    } else {
      continue;
    }
    const result = await db.prepare(sql).bind(at, detail, id).run();
    if ((result.meta.changes ?? 0) === 0) continue;
    mark(finding, [id]);
    await db.prepare("INSERT INTO events (request_id, actor, actor_kind, kind, detail, created_at) VALUES (?, 'AI hub (tự kiểm tra)', 'agent', 'health_fix', ?, ?)")
      .bind(id, detail, at).run();
  }
  return applied;
}

async function loadRows(env: Env): Promise<HealthRow[]> {
  const { results } = await env.DB.prepare(
    `SELECT r.id, r.project_id, r.status, r.title, r.type, r.priority, r.waiting_on, r.waiting_note, r.waiting_until, r.waiting_blocked_by, r.claimed_by,
       r.claim_until, r.updated_at, r.claimed_at, r.claim_renewed_at, (SELECT seen_at FROM machines WHERE id = r.claimed_by) AS holder_seen_at,
       b.status AS blocker_status, b.claimed_by AS blocker_claimed_by,
       b.claim_until AS blocker_claim_until, b.updated_at AS blocker_updated_at, b.waiting_on AS blocker_waiting_on, b.waiting_until AS blocker_waiting_until, COALESCE(cp.last_seen_at, cp.created_at) AS pass_seen,
       (SELECT COUNT(*) FROM capability_needs n WHERE n.request_id = r.id AND n.status = 'open') AS open_needs,
       bi.batch_id, db.created_at AS batch_at, db.dirty AS batch_dirty, db.dirty_note AS batch_dirty_note,
       (SELECT MAX(COALESCE(sp.last_seen_at, sp.created_at)) FROM batch_items sb JOIN cloud_passes sp ON sp.request_id = sb.request_id
         WHERE sb.batch_id = bi.batch_id AND sb.active = 1) AS batch_seen
     FROM requests r LEFT JOIN requests b ON b.id = r.waiting_blocked_by LEFT JOIN cloud_passes cp ON cp.request_id = r.id
       LEFT JOIN batch_items bi ON bi.request_id = r.id AND bi.active = 1 LEFT JOIN dispatch_batches db ON db.id = bi.batch_id
     WHERE r.status IN ('approved', 'in_progress') ORDER BY r.id`,
  ).all<HealthRow>();
  return results;
}

async function readJson<T>(env: Env, key: string, fallback: T): Promise<T> {
  const raw = await getSetting(env, key);
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch (error) {
    console.warn(JSON.stringify({ event: 'health_setting_unreadable', key, error: String(error) }));
    return fallback;
  }
}

/** Called by the cron loop for each job that threw, so the next self-check sees it (the cron log alone reaches nobody). */
export async function recordJobFailures(env: Env, failures: JobFailure[], now: number): Promise<void> {
  if (failures.length === 0) return;
  const kept = [...await readJson<JobFailure[]>(env, JOB_FAILURES_KEY, []), ...failures].slice(-JOB_FAILURES_KEPT);
  await setSetting(env, JOB_FAILURES_KEY, JSON.stringify(kept), new Date(now).toISOString());
}

/** `sessions`: live cloud sessions by cloudDispatch.liveSessions, the count the dispatcher uses (RT-1648), not requests held. */
export function snapshotText(rows: HealthRow[], findings: Finding[], now: number, sessions: number): string {
  const count = (pred: (r: HealthRow) => boolean): number => rows.filter(pred).length;
  const lines = [
    `Thời điểm: ${new Date(now).toISOString()}`,
    `Đã duyệt chờ làm: ${count((r) => r.status === 'approved')}; đang làm: ${count((r) => r.status === 'in_progress')}`
      + ` (chờ chủ dự án ${count((r) => r.waiting_on === 'owner')}, chờ hub ${count((r) => r.waiting_on === 'hub')},`
      + ` lịch hẹn ${count((r) => r.waiting_on === 'scheduled')}, phiên cloud giữ ${sessions})`,
    '',
    findings.length === 0 ? 'Phát hiện tự động: không có.' : 'Phát hiện tự động:',
    ...findings.map((f) => `- [${f.severity}]${f.fixed ? ' [đã tự sửa]' : f.fixing ? ' [đang xử lý, chờ xác nhận]' : ''} ${f.title}. ${f.detail}`),
  ];
  return lines.join('\n');
}

/**
 * The runtime that runs AI sessions (RT-0508, ADR 0077): the primary down (the hub already switched to machines), the
 * primary failing, or the weekly drill of the fallback failed.
 */
export async function runtimeFindings(env: Env, now: number): Promise<Finding[]> {
  const health = await refreshRuntime(env, now);
  const out: Finding[] = [];
  if (health.down_since) {
    out.push({
      key: 'runtime_primary_down', severity: 'high', fixed: false,
      title: 'Đường chính chạy phiên AI (routine) lỗi; đã tự chuyển sang phiên trên máy',
      detail: `Từ ${health.down_since}: ${health.last_error}. Máy theo watcher nhận mọi việc cloud làm được; hub thử lại routine mỗi giờ và tự quay lại khi được.`,
    });
  } else if (health.failures > 0) {
    out.push({
      key: 'runtime_primary_failing', severity: 'medium', fixed: false,
      title: `Đường chính chạy phiên AI lỗi ${health.failures} lần liên tiếp`, detail: health.last_error,
    });
  }
  const drill = await env.DB.prepare("SELECT request_id, outcome, detail, finished_at FROM runtime_drills WHERE outcome <> '' ORDER BY id DESC LIMIT 1")
    .first<{ request_id: number | null; outcome: string; detail: string; finished_at: string }>();
  if (drill?.outcome === 'failed') {
    out.push({
      key: 'runtime_drill_failed', severity: 'medium', fixed: false,
      title: 'Lần chạy thử đường dự phòng (phiên trên máy) gần nhất thất bại',
      detail: `${drill.request_id ? requestCode(drill.request_id) : ''} ${drill.detail}`.trim(),
    });
  }
  return out;
}

interface HealthState { keys: string[]; day: string; escalations: number }

export interface HealthReport {
  ran: boolean; findings: Finding[]; knowledge: Finding[]; verdict: HealthVerdict | null; escalated: boolean; filed: number | null; reason: string;
}

const vnDay = (now: number): string => new Date(now + 7 * 3600_000).toISOString().slice(0, 10);

async function spend(env: Env, usage: UsageRecord | null): Promise<void> {
  if (usage) await recordUsage(env, 'health', usage);
}

/** Cron entry: once per 30-minute slot. */
export async function runHealthCheck(env: Env, now: number, client: OpsClient | null, send: Send): Promise<HealthReport> {
  const report: HealthReport = { ran: false, findings: [], knowledge: [], verdict: null, escalated: false, filed: null, reason: '' };
  const slot = String(Math.floor(now / HEALTH_SLOT_MS));
  if (!(await setSetting(env, 'health_slot', slot, new Date(now).toISOString()))) return report;
  report.ran = true;
  const rows = await loadRows(env);
  const dueIds = rows.filter((r) => r.status === 'in_progress' && r.waiting_on === 'scheduled' && ms(r.waiting_until) > 0 && ms(r.waiting_until) <= now).map((r) => r.id);
  const resting = await noProgressHolds(env, dueIds, now); // RT-0886: due but resting by design (RT-0904 backoff)
  const { lastRound, skips } = await loadSkips(env);
  const findings = probe(rows, await readJson<JobFailure[]>(env, JOB_FAILURES_KEY, []), now, limitsOf(await loadTuning(env)), resting, skips, lastRound, await loadHolders(env));
  const confirmation = await confirmPending(env, await loadPending(env), now);
  const applied = await fixFindings(env, findings, now);
  const reapplied = new Set(applied.map((fix) => fix.key));
  await savePending(env, [...confirmation.waiting.filter((fix) => !reapplied.has(fix.key)), ...applied], now);
  findings.push(...confirmation.confirmed, ...confirmation.expired);
  findings.push(...await runtimeFindings(env, now));
  findings.push(...await cloudCostFindings(env, now)); // RT-0793: day/session cost caps, model outside the account's list
  findings.push(...await projectCostFindings(env, now)); // RT-1176: per-project week/month cap at 70/90/100%
  findings.push(...await aiAnomalyFindings(env, now)); // RT-0515: cost spike, unusual tool calls, failed injection suite
  report.findings = findings;
  const state = await readJson<HealthState>(env, 'health_state', { keys: [], day: '', escalations: 0 });
  const open = findings.filter((f) => !f.fixed && !f.fixing);
  const persistent = open.filter((f) => f.severity !== 'low' && state.keys.includes(f.key));
  // Stale project knowledge (RT-0376) is reported and logged but never escalates or counts as a problem to fix.
  const knowledge = probeKnowledge(await loadKnowledgeRows(env), now);
  for (const item of await newKnowledgeFindings(env, knowledge, new Date(now).toISOString())) console.warn(JSON.stringify({ event: 'knowledge_stale', key: item.key, detail: item.detail }));
  report.knowledge = knowledge;
  const snapshot = snapshotText(rows, findings, now, await liveSessions(env, now)) + knowledgeText(knowledge);

  let triage = '';
  if (client && (await dailyBudget(env, 'health', now)).ok) {
    const answer = await triageHealth(client, env, snapshot);
    await spend(env, answer.usage);
    report.verdict = answer.value;
    triage = answer.value ? `${answer.value.verdict}: ${answer.value.summary} (${answer.value.reason})` : `không đọc được (${answer.stop})`;
  }
  const highOpen = open.some((f) => f.severity === 'high');
  const wantsHelp = report.verdict?.escalate === true && report.verdict.verdict !== 'ok';
  const escalate = highOpen || persistent.length > 0 || wantsHelp;
  report.reason = [highOpen ? 'phát hiện nghiêm trọng chưa tự sửa được' : '', persistent.length ? `${persistent.length} phát hiện kéo dài 2 lượt` : '',
    wantsHelp ? 'model kiểm tra nhanh đề nghị' : ''].filter(Boolean).join('; ');

  const day = vnDay(now);
  const usedToday = state.day === day ? state.escalations : 0;
  let diagnosis = '';
  if (escalate && client && usedToday < MAX_ESCALATIONS_PER_DAY && (await dailyBudget(env, 'health', now)).ok) {
    report.escalated = true;
    const answer = await diagnoseHealth(client, env, snapshot, triage || 'không có (thiếu khoá hoặc hết ngân sách)');
    await spend(env, answer.usage);
    const value = answer.value;
    if (value) {
      diagnosis = value.diagnosis;
      if (value.file_fix) {
        const filed = await fileProposal(env, {
          project_id: value.project_id || 'request-tracking', title: value.title, description: `${value.description}\n\n**Chẩn đoán:** ${value.diagnosis}`,
          business_reason: 'AI hub tự kiểm tra sức khoẻ phát hiện việc bị kẹt; sửa để yêu cầu không đứng yên.',
          acceptance_criteria: value.acceptance_criteria, owner_provides: '', priority: 'high', grant: true,
          context: `**Ảnh chụp lúc phát hiện**\n\n${snapshot}`,
          footer: '_Yêu cầu sửa do AI hub tự lập sau lượt tự kiểm tra sức khoẻ (RT-0357): ưu tiên cao, tự duyệt nếu không có thao tác nguy hiểm._',
        });
        report.filed = filed.id ?? filed.duplicateOf;
      }
    }
  }
  await setSetting(env, 'health_state', JSON.stringify({
    keys: open.map((f) => f.key), day, escalations: usedToday + (report.escalated ? 1 : 0),
  } satisfies HealthState), new Date(now).toISOString());

  const changed = open.map((f) => f.key).sort().join() !== [...state.keys].sort().join();
  if (findings.some((f) => f.fixed || f.fixing) || report.escalated || (changed && open.length > 0)) {
    // The owner is called only for a serious problem the hub could neither fix nor hand to a fix request.
    const call = highOpen && report.filed === null;
    // RT-1448: a call names only the serious findings; soft cost-cap percentages are a merged warning that never asks the owner.
    const shown = call ? findings.filter((f) => f.severity === 'high') : findings;
    const lines = [
      '🩺 **Tự kiểm tra hệ thống**' + (report.verdict ? ` · ${report.verdict.summary}` : ''),
      ...shown.slice(0, 10).map((f) => `• ${f.fixed ? '🔧 đã tự sửa: ' : f.fixing ? '⏳ đang xử lý: ' : f.severity === 'high' ? '🔴 ' : '🟡 '}${f.title}`),
      diagnosis ? `Chẩn đoán (model cao hơn): ${diagnosis}` : '',
      report.filed !== null ? `Đã mở yêu cầu sửa ${requestCode(report.filed)}.` : '',
    ].filter(Boolean);
    await send(lines.join('\n').slice(0, 1900), call);
  }
  return report;
}
