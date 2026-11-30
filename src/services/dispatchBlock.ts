import type { Env } from '../env';
import { fireTargets } from './accountLanes';
import { liveSessions, wakeQueue } from './cloudDispatch';
import { WAITING_CODE } from './dispatchSkips';
import { recordHolders } from './sessionHolders';
import type { AccountDecision } from './wakeDecisionLog';

/**
 * RT-1648: the exact constraint that kept each overdue request from a session in a standby round. Before this, every
 * overdue request that no rule of its own blocked was recorded as `no_free_session`, and only a round that woke nobody
 * replaced it with its reason: a round that woke a session for other work (one ready account with a narrow lane while the
 * others were paused) left the generic code, which then read as "no free session" while 2 of 12 seats were busy.
 * Now the round notes, per account it looked at, which requests its lane queued, which got a slot and why it stopped;
 * `no_free_session` is left only when every eligible account that had a slot for the request was at its own cap.
 */
export interface AccountSeen {
  account: string;
  /** The account's session cap and what was counted against it (live sessions plus wakes of this round). */
  sessions: number;
  counted: number;
  /** Requests waiting in the account's lane (wakeQueue of its lane). */
  lane: ReadonlySet<number>;
  /** The lane's requests with a free project slot (wakeSlots), empty when the wake gate stayed closed. */
  slots: ReadonlySet<number>;
  /** Why the account stopped waking ('' = it woke sessions, for the requests queued first). */
  why: string;
}

export interface RoundView {
  /** The round's own reason ('' when it woke sessions). */
  reason: string;
  wokenFor: ReadonlySet<number>;
  /** Accounts the round looked at, in the order it did (a second pass replaces the first). */
  seen: readonly AccountSeen[];
  /** Every request of the global wake queue this round. */
  queued: ReadonlySet<number>;
}

/** The constraint for one overdue request: the first that holds, from the request outward to the accounts. */
export function blockingConstraint(id: number, view: RoundView): string {
  if (view.wokenFor.has(id)) return 'woken';
  if (view.seen.length === 0) return view.reason || 'no_ready_account';
  if (!view.queued.has(id)) return 'not_in_queue';
  const inLane = view.seen.filter((a) => a.lane.has(id));
  if (inLane.length === 0) return 'no_lane_account';
  const withSlot = inLane.filter((a) => a.slots.has(id));
  if (withSlot.length === 0) return inLane.every((a) => a.why === 'below_threshold') ? 'below_threshold' : 'no_slots';
  if (withSlot.every((a) => a.counted >= a.sessions)) return WAITING_CODE;
  const open = withSlot.find((a) => a.counted < a.sessions);
  return open?.why ? open.why : 'queued_behind';
}

/** What the round saw, for the log and the finding: caps of the eligible accounts, what was counted, who was left out. */
export interface BlockSummary {
  at: string;
  /** Sum of every configured account's session cap. */
  max: number;
  /** Sum of the caps of the accounts the round could wake (ready, not paused/cooling/held). */
  eligible: number;
  /** Live sessions, counted by cloudDispatch.liveSessions (the one count the hub overview shows too). */
  live: number;
  /** Accounts left out before their lane was looked at, by reason (paused, cooldown, silent, limit_hold, ...). */
  excluded: Record<string, string[]>;
  /** Per eligible account: cap, counted, lane and slot sizes and why it stopped. */
  accounts: Array<{ account: string; sessions: number; counted: number; lane: number; slots: number; why: string }>;
  /** Per overdue request: its constraint. */
  requests: Array<{ id: number; reason: string }>;
}

export function summarize(
  view: RoundView, at: string, totals: { max: number; live: number }, excludedBy: ReadonlyArray<{ account: string; excluded?: string }>,
  ids: readonly number[],
): BlockSummary {
  const looked = new Set(view.seen.map((a) => a.account));
  const excluded: Record<string, string[]> = {};
  for (const a of excludedBy) {
    if (!a.excluded || looked.has(a.account)) continue;
    (excluded[a.excluded] ??= []).push(a.account);
  }
  return {
    at, max: totals.max, eligible: view.seen.reduce((n, a) => n + a.sessions, 0), live: totals.live, excluded,
    accounts: view.seen.map((a) => ({ account: a.account, sessions: a.sessions, counted: a.counted, lane: a.lane.size, slots: a.slots.size, why: a.why })),
    requests: ids.map((id) => ({ id, reason: blockingConstraint(id, view) })),
  };
}

/** One sentence for the finding: eligible seats out of the total, what was counted, who was left out and why. */
export function summaryText(summary: BlockSummary): string {
  const out = Object.entries(summary.excluded).map(([why, names]) => `${why}: ${names.join(', ')}`).join('; ');
  const per = summary.accounts.map((a) => `${a.account} ${a.counted}/${a.sessions}, hàng chờ ${a.lane}, có chỗ ${a.slots}${a.why ? `, dừng: ${a.why}` : ''}`).join('; ');
  return `Vòng ${summary.at}: phiên tối đa ${summary.max}, đủ điều kiện ${summary.eligible}, đang chạy ${summary.live}`
    + `${per ? `; tài khoản xét: ${per}` : ''}${out ? `; bị loại: ${out}` : ''}.`;
}

/**
 * After the round: each overdue request still on the generic code gets its exact constraint, and the round's summary is
 * logged (`dispatch_blocked`). Recording never changes who gets work.
 */
export async function recordBlocks(env: Env, now: number, summary: BlockSummary): Promise<void> {
  const at = new Date(now).toISOString();
  console.info(JSON.stringify({ event: 'dispatch_blocked', ...summary }));
  const statements = summary.requests.filter((r) => r.reason !== WAITING_CODE).map((r) => env.DB.prepare(
    'UPDATE dispatch_skips SET reason = ?1 WHERE request_id = ?2 AND reason = ?3 AND last_at = ?4',
  ).bind(r.reason, r.id, WAITING_CODE, at));
  if (statements.length > 0) await env.DB.batch(statements);
}

/**
 * The standby round's notes (cloudDispatch.fireStandby): the constraint of each overdue request in `ids` and the seats
 * (sessionHolders.recordHolders) with the eligible caps and the accounts left out, so the finding never reads "2 of 12"
 * when only one account's 3 seats could take work.
 */
export async function noteRound(
  env: Env, now: number,
  round: { reason: string; wokenFor: ReadonlySet<number>; seen: ReadonlyMap<string, AccountSeen>; accounts: ReadonlyMap<string, AccountDecision> },
  ids: readonly number[],
): Promise<BlockSummary> {
  const max = fireTargets(env).reduce((n, t) => n + t.sessions, 0);
  const live = await liveSessions(env, now);
  const queued = new Set((await wakeQueue(env, now)).map((c) => c.id));
  const view: RoundView = { reason: round.reason, wokenFor: round.wokenFor, seen: [...round.seen.values()], queued };
  const summary = summarize(view, new Date(now).toISOString(), { max, live }, [...round.accounts.values()], ids);
  if (ids.length > 0) await recordBlocks(env, now, summary);
  await recordHolders(env, now, max, live, { eligible: summary.eligible, excluded: summary.excluded });
  return summary;
}
