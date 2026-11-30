import type { Env } from '../env';
import { accountEnv, accountIdOf, asLane, isOverflow, type FireTarget, type LaneFilter } from './accountLanes';
import { getSetting, setSetting } from './settings';
import type { AccountDecision } from './wakeDecisionLog';

/**
 * RT-1547: a `cap_full` skip states the truth. A round or event wake that leaves an account out for its session cap
 * records what it counted (the sessions held against the cap, plus wakes still starting), the cap applied and the cap's
 * name (the account's own ROUTINE_SESSIONS[_n] or its plan's share, dispatch_tuning.plan_capacity.<plan>), so a health
 * finding no longer reads "cap full" next to "22 seats, 4 counted" without saying which account's cap was full.
 * A round says `cap_full` only when every account that saw work in its lane was stopped by its own cap.
 */

export const CAP_FULL_KEY = 'dispatch_cap_full';

/** Which sessions an account's cap is held against (capSessions): its own, those of its lane, or every cloud session. */
export type CapScope = 'own' | 'lane' | 'all';

export interface CapHold { account: string; counted: number; starting: number; cap: number; cap_name: string; scope: CapScope }

/** The setting that gave `target` its session cap at `now` (mirrors accountLanes.capacityOf). */
export function capName(env: Env, target: Pick<FireTarget, 'name' | 'plan' | 'sessions'>, now: number): string {
  const id = accountIdOf(target.name);
  const raw = accountEnv(env, 'ROUTINE_SESSIONS', id);
  const until = accountEnv(env, 'ROUTINE_CAP_UNTIL', id);
  const own = raw !== undefined && raw !== '' && Number(raw) === target.sessions && (!until || now < Date.parse(until));
  return own ? (id === '1' ? 'ROUTINE_SESSIONS' : `ROUTINE_SESSIONS_${id}`) : `plan_capacity.${target.plan}`;
}

export function capScope(env: Env, name: FireTarget['name'], lane: LaneFilter): CapScope {
  if (isOverflow(env, name)) return 'own';
  const filter = asLane(lane);
  return filter.orgs === null && filter.projects === null && filter.skip.length === 0 ? 'all' : 'lane';
}

export function capHold(
  env: Env, target: Pick<FireTarget, 'name' | 'plan' | 'sessions'>, lane: LaneFilter, now: number, counted: number, starting = 0,
): CapHold {
  return { account: target.name, counted, starting, cap: target.sessions, cap_name: capName(env, target, now), scope: capScope(env, target.name, lane) };
}

const SCOPE_TEXT: Readonly<Record<CapScope, string>> = {
  own: 'phiên của riêng tài khoản', lane: 'phiên trong làn của tài khoản', all: 'phiên cloud của mọi tài khoản',
};

/** One line per held cap, e.g. "account-3: đang tính 2 phiên của riêng tài khoản, trần 2 (plan_capacity.pro)". */
export function capHoldText(hold: CapHold): string {
  const starting = hold.starting > 0 ? ` + ${hold.starting} đang khởi động` : '';
  return `${hold.account}: đang tính ${hold.counted} ${SCOPE_TEXT[hold.scope]}${starting}, trần ${hold.cap} (${hold.cap_name})`;
}

export interface IdleFlags { room: number; belowThreshold: boolean; skippedNoWork: boolean }

/**
 * Why a round woke nobody. `cap_full` only when every account that had work queued in its lane was at its own cap: one
 * small account at its cap (a Pro plan's 2 seats) while another account had room no longer names the round cap_full.
 */
export function roundIdleReason(accounts: readonly AccountDecision[], flags: IdleFlags): string {
  if (flags.room <= 0) return 'no_room';
  const withWork = accounts.filter((a) => (a.queue ?? 0) > 0);
  if (withWork.length > 0 && withWork.every((a) => a.excluded === 'cap_full')) return 'cap_full';
  if (flags.belowThreshold) return 'below_threshold';
  if (flags.skippedNoWork) return 'no_work_precheck';
  if (withWork.some((a) => a.excluded === 'no_slots')) return 'no_slots';
  if (withWork.some((a) => a.excluded === 'fires_spent')) return 'fires_spent';
  return 'no_work';
}

/** The caps a cap_full round found held, kept for the health finding (dispatchSkips.loadSkips). */
export async function recordCapFull(env: Env, now: number, accounts: readonly AccountDecision[]): Promise<string> {
  const note = accounts.filter((a) => a.excluded === 'cap_full' && a.cap).map((a) => a.cap).join('; ');
  const at = new Date(now).toISOString();
  await setSetting(env, CAP_FULL_KEY, JSON.stringify({ at, note }), at);
  return note;
}

/** The note of the last cap_full round ('' when none was recorded or the row cannot be read, which is logged). */
export async function capFullNote(env: Env): Promise<string> {
  const raw = await getSetting(env, CAP_FULL_KEY);
  if (!raw) return '';
  try {
    const parsed = JSON.parse(raw) as { note?: unknown };
    return typeof parsed.note === 'string' ? parsed.note : '';
  } catch (error) {
    console.error(JSON.stringify({ event: 'dispatch_cap_full_unreadable', error: String(error).slice(0, 200) }));
    return '';
  }
}

/**
 * RT-1645: who holds the slots and who is left waiting. Holders: requests of the account's live batches (a pass seen in
 * the last `stallMs`); waiting: the first overdue scheduled requests of the queue with minutes overdue. Names only, no content.
 */
export async function capWho(
  env: Env, now: number, account: string, stallMs: number,
  waiting: ReadonlyArray<{ id: number; due_since?: string }>,
): Promise<string> {
  const rows = await env.DB.prepare(
    `SELECT DISTINCT bi.request_id AS id FROM dispatch_batches db JOIN batch_items bi ON bi.batch_id = db.id AND bi.active = 1
       JOIN cloud_passes cp ON cp.request_id = bi.request_id
      WHERE db.account = ?1 AND COALESCE(cp.last_seen_at, cp.created_at) >= ?2 LIMIT 12`,
  ).bind(account, new Date(now - stallMs).toISOString()).all<{ id: number }>();
  const held = (rows.results ?? []).map((r) => `RT-${r.id}`).join(', ') || 'không rõ';
  const late = waiting.filter((w) => w.due_since).slice(0, 5)
    .map((w) => `RT-${w.id} quá hạn ${Math.max(0, Math.floor((now - Date.parse(w.due_since ?? '')) / 60_000))} phút`).join(', ');
  return `; giữ slot: ${held}${late ? `; bị bỏ qua: ${late}` : ''}`;
}
