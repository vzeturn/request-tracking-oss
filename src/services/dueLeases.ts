import type { Env } from '../env';
import { requestCode } from '../shared';
import { CLOUD_HOLDER, DISPATCH_NOTE, NEEDS_IMAC } from './cloudDispatch';
import { OPS_HOLDER } from './opsAgent';
import { getSetting } from './settings';

/**
 * A machine that holds a due scheduled request but neither touched it (a session write bumps `updated_at`) nor claimed
 * it fresh (`claimed_at`) for this long loses the lease (RT-0392, ADR 0065).
 */
export const DUE_IDLE_MS = 20 * 60_000;

export interface DueLeaseRow {
  id: number; project_id: string; status: string; waiting_on: string; waiting_until: string; waiting_note: string;
  claimed_by: string; claim_until: string; updated_at: string; claimed_at: string; claim_renewed_at: string;
}

export interface DueLeaseDecision {
  request: string; project: string; holder: string; action: 'revoked' | 'kept';
  reason: 'holder_idle' | 'needs_imac' | 'holder_active'; due: string; idle_minutes: number; claim_until: string;
  claimed_at: string; renewed_at: string; holder_seen_at: string; last_write: string;
}

export const DUE_LEASE_COLUMNS = 'id, project_id, status, waiting_on, waiting_until, waiting_note, claimed_by, claim_until, updated_at, claimed_at, claim_renewed_at';

/** The holder machine's last check-in (`machines.seen_at`), or '' when it never checked in. */
export async function holderSeenAt(env: Env, machine: string): Promise<string> {
  const row = await env.DB.prepare('SELECT seen_at FROM machines WHERE id = ?').bind(machine).first<{ seen_at: string }>();
  return row?.seen_at ?? '';
}

/** The facts that explain a hold: set, renewed, holder's last check-in and the last write on the request. */
export const holdFacts = (row: DueLeaseRow, holderSeen: string): Pick<DueLeaseDecision, 'claimed_at' | 'renewed_at' | 'holder_seen_at' | 'last_write'> =>
  ({ claimed_at: row.claimed_at, renewed_at: row.claim_renewed_at, holder_seen_at: holderSeen, last_write: row.updated_at });

const orUnknown = (at: string): string => at || 'không rõ';

/** Vietnamese timeline text for a released hold; one builder for the cron step and the refused renewal. */
export function dueLeaseRevokedText(row: DueLeaseRow, holderSeen: string, idleMinutes: number): string {
  return `Gỡ quyền giữ của máy ${row.claimed_by}: lịch đến hạn lúc ${row.waiting_until}, máy đặt giữ lúc ${orUnknown(row.claimed_at)}, `
    + `gia hạn gần nhất ${orUnknown(row.claim_renewed_at)}, máy báo hoạt động lần cuối ${orUnknown(holderSeen)}, lần ghi cuối trên yêu cầu ${row.updated_at}; `
    + `im ${idleMinutes} phút (ngưỡng ${DUE_IDLE_MS / 60_000} phút). Yêu cầu trả về hàng chờ cho phiên khác nhận.`;
}

/** Records the release on the request's timeline. It must not touch `updated_at`: an event is not activity of the holder. */
export async function recordDueLeaseRevoked(env: Env, row: DueLeaseRow, holderSeen: string, idleMinutes: number, now: number): Promise<void> {
  await env.DB.prepare("INSERT INTO events (request_id, actor, actor_kind, kind, detail, created_at) VALUES (?, 'AI hub (tự kiểm tra)', 'agent', 'due_lease_revoked', ?, ?)")
    .bind(row.id, dueLeaseRevokedText(row, holderSeen, idleMinutes), new Date(now).toISOString()).run();
}

const isMachine = (holder: string): boolean => holder !== '' && holder !== 'cloud' && holder !== OPS_HOLDER;

/** True when the request is a scheduled one already due that a machine holds under a live lease. */
export function isDueMachineLease(row: DueLeaseRow, now: number): boolean {
  const at = new Date(now).toISOString();
  return row.status === 'in_progress' && row.waiting_on === 'scheduled' && row.waiting_until !== '' && row.waiting_until <= at
    && isMachine(row.claimed_by) && row.claim_until > at;
}

/** Minutes since anything last touched the due request: its due time, a write, or a fresh claim, whichever is latest. */
export const dueIdleMs = (row: DueLeaseRow, now: number): number =>
  now - Date.parse([row.waiting_until, row.updated_at, row.claimed_at].reduce((a, b) => (b > a ? b : a), ''));

export const dueIdleMinutes = (row: DueLeaseRow, now: number): number => Math.max(0, Math.floor(dueIdleMs(row, now) / 60_000));

/** The rule: a due machine lease the machine does not work (and that is not the iMac's own to do) is stale. */
export function isStaleDueLease(row: DueLeaseRow, now: number): boolean {
  return isDueMachineLease(row, now) && !row.waiting_note.startsWith(NEEDS_IMAC) && dueIdleMs(row, now) > DUE_IDLE_MS;
}

/**
 * Cron step before the standby fire: takes back the lease of every due scheduled request whose machine holder has been
 * silent for DUE_IDLE_MS, so the cloud picks it up in the same round. The revoke is guarded on the exact lease, so a
 * holder that renews meanwhile wins. Every decision is logged; `[cần iMac]` requests are kept (the cloud cannot take them).
 */
export async function reclaimDueLeases(env: Env, now: number): Promise<DueLeaseDecision[]> {
  const at = new Date(now).toISOString();
  const { results } = await env.DB.prepare(
    `SELECT ${DUE_LEASE_COLUMNS} FROM requests
      WHERE status = 'in_progress' AND waiting_on = 'scheduled' AND waiting_until <> '' AND waiting_until <= ?1
        AND claimed_by NOT IN ('', 'cloud', ?2) AND claim_until > ?1
      ORDER BY waiting_until, id LIMIT 50`,
  ).bind(at, OPS_HOLDER).all<DueLeaseRow>();
  const decisions: DueLeaseDecision[] = [];
  for (const row of results) {
    const seen = await holderSeenAt(env, row.claimed_by);
    const base = {
      ...holdFacts(row, seen),
      request: requestCode(row.id), project: row.project_id, holder: row.claimed_by, due: row.waiting_until,
      idle_minutes: dueIdleMinutes(row, now), claim_until: row.claim_until,
    };
    let decision: DueLeaseDecision;
    if (row.waiting_note.startsWith(NEEDS_IMAC)) decision = { ...base, action: 'kept', reason: 'needs_imac' };
    else if (!isStaleDueLease(row, now)) decision = { ...base, action: 'kept', reason: 'holder_active' };
    else {
      const done = await env.DB.prepare("UPDATE requests SET claimed_by = '', claim_until = '', claim_account = '' WHERE id = ? AND claimed_by = ? AND claim_until = ?")
        .bind(row.id, row.claimed_by, row.claim_until).run();
      if (!(done.meta.changes ?? 0)) continue; // the holder renewed or someone else took it meanwhile
      decision = { ...base, action: 'revoked', reason: 'holder_idle' };
      await recordDueLeaseRevoked(env, row, seen, base.idle_minutes, now);
    }
    const { action, ...fields } = decision;
    console.warn(JSON.stringify({ event: action === 'revoked' ? 'due_lease_revoked' : 'due_lease_kept', ...fields }));
    decisions.push(decision);
  }
  return decisions;
}

/**
 * Orphan cloud holds (RT-0735). A scheduled request kept the name "cloud" after its session had gone: the self-check
 * hands a silent batch back (due now, claim run out, pass revoked) and a session that parks a request on its own
 * schedule used to keep the mark. The dispatcher took such requests anyway, but every reader (holder shown in the
 * self-check, the "phiên cloud giữ" count, a machine's claim against a live claim) saw a session that did not exist.
 * A session that called after the request fell due, under a live claim, works it and is never touched.
 */
export const ORPHAN_GRACE_MS = 5 * 60_000;
const GRACE_SETTING = 'orphan_grace_minutes';

/** RT-1154: how long a cloud hold may stay silent after the request fell due; setting `orphan_grace_minutes` (3-30), default 5. */
export async function orphanGraceMs(env: Env): Promise<number> {
  const minutes = Number(await getSetting(env, GRACE_SETTING));
  return Number.isFinite(minutes) && minutes >= 3 && minutes <= 30 ? minutes * 60_000 : ORPHAN_GRACE_MS;
}

export type CloudHoldReason = 'claim_expired' | 'no_call_since_due' | 'parked_by_session' | 'session_active' | 'in_grace';

export interface CloudHoldRow {
  id: number; project_id: string; waiting_until: string; waiting_note: string; claim_until: string; claimed_at: string;
  session: string | null; pass_seen: string | null; pass_revoked: number | null;
}

export interface CloudHoldDecision {
  request: string; project: string; action: 'released' | 'kept'; reason: CloudHoldReason; due: string; claim_until: string;
  claimed_at: string; session: string; pass_seen: string; pass_revoked: number | null;
}

/** Why the cloud's mark on this scheduled request stands for no session (released), or why it is kept. */
export function cloudHoldReason(row: CloudHoldRow, now: number, graceMs = ORPHAN_GRACE_MS): CloudHoldReason {
  const at = new Date(now).toISOString();
  if (row.waiting_until === '' || row.waiting_until > at) {
    // Not due: only the dispatch's own "working" schedule is a session's lease; any other schedule is a parked request.
    return row.waiting_note.startsWith(DISPATCH_NOTE) ? 'session_active' : 'parked_by_session';
  }
  if (row.claim_until <= at) return 'claim_expired';
  if (row.pass_revoked === 0 && (row.pass_seen ?? '') >= row.waiting_until) return 'session_active';
  return now - Date.parse(row.waiting_until) > graceMs ? 'no_call_since_due' : 'in_grace';
}

const RELEASED: ReadonlySet<CloudHoldReason> = new Set(['claim_expired', 'no_call_since_due', 'parked_by_session']);

function cloudHoldText(row: CloudHoldRow, reason: CloudHoldReason, graceMs: number): string {
  const why = reason === 'claim_expired' ? 'hạn giữ đã hết'
    : reason === 'no_call_since_due' ? `đến hạn quá ${graceMs / 60_000} phút mà phiên chưa gọi hub lần nào`
    : 'phiên đã tự đặt lịch hẹn và rời yêu cầu';
  const next = reason === 'parked_by_session' ? 'Yêu cầu được giao lại cho phiên mới khi đến hạn.' : 'Yêu cầu trả về hàng chờ cho phiên khác nhận ngay.';
  return `Nhả dấu giữ "cloud" không còn phiên nào đứng sau (${why}): lịch hẹn lúc ${row.waiting_until}, đặt giữ lúc ${orUnknown(row.claimed_at)}, `
    + `hạn giữ ${row.claim_until || 'không có'}, phiên ${row.session ?? 'không rõ'} gọi hub lần cuối ${row.pass_seen ?? 'chưa từng'}`
    + `${row.pass_revoked === 1 ? ' (thẻ cloud đã thu hồi)' : ''}. ${next}`;
}

/**
 * Cron step of every 5-minute round, right after reclaimDueLeases: releases the orphan cloud holds on scheduled
 * requests, on the timeline (`claim_released`, `updated_at` untouched) and in the log (`cloud_hold_released` with the
 * request code and reason). Also the one-time catch-up for holds left before RT-0735 (parked_by_session); after that
 * setWaiting releases the mark itself. The release is guarded on the exact claim, so a session renewing meanwhile wins.
 */
export async function releaseOrphanCloudHolds(env: Env, now: number): Promise<CloudHoldDecision[]> {
  const at = new Date(now).toISOString();
  const { results } = await env.DB.prepare(
    `SELECT r.id, r.project_id, r.waiting_until, r.waiting_note, r.claim_until, r.claimed_at, cp.session,
       COALESCE(cp.last_seen_at, cp.created_at) AS pass_seen, cp.revoked AS pass_revoked
       FROM requests r LEFT JOIN cloud_passes cp ON cp.request_id = r.id
      WHERE r.status = 'in_progress' AND r.waiting_on = 'scheduled' AND r.claimed_by = ?1
        AND (r.waiting_until <= ?2 OR r.waiting_note NOT LIKE ?3)
      ORDER BY r.waiting_until, r.id LIMIT 100`,
  ).bind(CLOUD_HOLDER, at, `${DISPATCH_NOTE}%`).all<CloudHoldRow>();
  const decisions: CloudHoldDecision[] = [];
  const graceMs = await orphanGraceMs(env);
  for (const row of results) {
    const reason = cloudHoldReason(row, now, graceMs);
    const decision: CloudHoldDecision = {
      request: requestCode(row.id), project: row.project_id, action: RELEASED.has(reason) ? 'released' : 'kept', reason,
      due: row.waiting_until, claim_until: row.claim_until, claimed_at: row.claimed_at, session: row.session ?? '',
      pass_seen: row.pass_seen ?? '', pass_revoked: row.pass_revoked,
    };
    if (decision.action === 'released') {
      const done = await env.DB.prepare(
        "UPDATE requests SET claimed_by = '', claim_until = '', claim_account = '' WHERE id = ? AND claimed_by = ? AND claim_until = ? AND waiting_on = 'scheduled' AND waiting_until = ?",
      ).bind(row.id, CLOUD_HOLDER, row.claim_until, row.waiting_until).run();
      if (!(done.meta.changes ?? 0)) continue; // renewed or taken meanwhile
      await env.DB.prepare("INSERT INTO events (request_id, actor, actor_kind, kind, detail, created_at) VALUES (?, 'AI hub (tự kiểm tra)', 'agent', 'claim_released', ?, ?)")
        .bind(row.id, cloudHoldText(row, reason, graceMs), at).run();
      console.warn(JSON.stringify({ event: 'cloud_hold_released', ...decision }));
    } else {
      console.info(JSON.stringify({ event: 'cloud_hold_kept', ...decision }));
    }
    decisions.push(decision);
  }
  return decisions;
}
