import { forbidden } from '../env';
import { requestCode } from '../shared';
import { isStaff, type Ctx } from './context';
import { HUB_OWNER_ACTOR_NAMES } from './needsInfoSweep';
import { DAY, vnDate } from './performanceCalc';

/**
 * Daily zero-touch report (RT-1598, ADR 0167): per Vietnam day (GMT+7), the requests accepted that day and how many of
 * them no person touched after filing, against the owner's target of 90%, split by the worker that made the last delivery
 * (iMac, cloud, hub AI; a person; none). Read straight from D1 so any day can be reproduced:
 * - human touch: an event by a person (not an agent, system or hub actor) other than the creation event, up to the close;
 *   an auto-unblock answer recorded in the owner's name before RT-1598 is a machine's;
 * - worker: the actor of the last action:deliver event (agent names with "cloud" or "iMac", other machines are the hub);
 * - hub share (RT-1621): of the requests accepted that day (each one was approved), the ones the hub delivered last,
 *   against HUB_SHARE_TARGET_PCT. A request the hub coded but a session delivered counts for the session.
 */
export const ZERO_TOUCH_TARGET_PCT = 90;
/** RT-1621: the share of the day's finished (accepted) requests whose last delivery the hub AI made itself; the owner's target. */
export const HUB_SHARE_TARGET_PCT = 50;
export const ZERO_TOUCH_DEFAULT_DAYS = 7;
export const ZERO_TOUCH_MAX_DAYS = 31;
const TOUCHED_LIST = 20;

export type Worker = 'imac' | 'cloud' | 'hub' | 'person' | 'none';
const WORKERS: Worker[] = ['imac', 'cloud', 'hub', 'person', 'none'];

export interface TouchEvent { request_id: number; actor: string; actor_kind: string; kind: string; detail: string; created_at: string }
export interface ClosedRow { id: number; project_id: string; closed_at: string; deliverer: string | null; deliverer_kind: string | null }
export interface Share { closed: number; zero_touch: number; pct: number | null }
export interface Touched { request: string; project: string; by: string; kind: string; at: string }
export interface HubShare { hub_closed: number; hub_share_pct: number | null; hub_share_met: boolean | null }
export interface ZeroTouchDay extends Share, HubShare { date: string; met: boolean | null; by_worker: Record<Worker, Share>; touched: Touched[] }
export interface ZeroTouchQuery { project?: string; days?: number; now?: number }

/** Owner-kind actors of the hub's own jobs ("Hệ thống (...)", "AI hub (...)") and agent names ("AI (iMac)"). */
const MACHINE_NAME = /^(Hệ thống|AI hub|AI \()/;
/** The wording of the auto-unblock answers (workflow.ts, work.ts, workScopes.ts), once recorded under the acting owner. */
const OLD_UNBLOCK = /^RT-\d+\b.*(phần đang chờ đã xong, AI sẽ làm tiếp$|tạm dừng dài, không giữ tệp nữa: làm tiếp ngay$|(xong|đã hủy), AI làm tiếp$)/;

const pct = (part: number, whole: number): number | null => (whole ? Math.round((part / whole) * 1000) / 10 : null);

/** The hub's share of `closed` finished requests. Pure. */
export function hubShare(hubClosed: number, closed: number): HubShare {
  const share = pct(hubClosed, closed);
  return { hub_closed: hubClosed, hub_share_pct: share, hub_share_met: share === null ? null : share >= HUB_SHARE_TARGET_PCT };
}

/** An event no person made. Pure. */
export function isMachine(e: Pick<TouchEvent, 'actor' | 'actor_kind' | 'kind' | 'detail'>): boolean {
  if (e.actor_kind === 'agent' || e.actor_kind === 'system') return true;
  if (e.actor_kind === 'partner' || e.actor_kind === 'viewer') return false;
  if (MACHINE_NAME.test(e.actor) || HUB_OWNER_ACTOR_NAMES.includes(e.actor)) return true;
  return e.kind === 'answered' && OLD_UNBLOCK.test(e.detail.trim());
}

function workerOf(row: ClosedRow): Worker {
  if (!row.deliverer_kind) return 'none';
  const actor = row.deliverer ?? '';
  if (!isMachine({ actor, actor_kind: row.deliverer_kind, kind: 'action:deliver', detail: '' })) return 'person';
  if (/cloud/i.test(actor)) return 'cloud';
  if (/imac/i.test(actor)) return 'imac';
  return 'hub';
}

/** The days in `dates` (YYYY-MM-DD, GMT+7) from the closed requests and the events that may touch them. Pure. */
export function zeroTouchDays(closed: ClosedRow[], events: TouchEvent[], dates: string[]): ZeroTouchDay[] {
  const closedAt = new Map(closed.map((r) => [r.id, r.closed_at]));
  const firstTouch = new Map<number, TouchEvent>();
  for (const e of [...events].sort((a, b) => a.created_at.localeCompare(b.created_at))) {
    if (e.kind.startsWith('created') || isMachine(e) || firstTouch.has(e.request_id)) continue;
    const end = closedAt.get(e.request_id);
    if (end && e.created_at <= end) firstTouch.set(e.request_id, e);
  }
  const share = (rows: ClosedRow[]): Share => {
    const zero = rows.filter((r) => !firstTouch.has(r.id)).length;
    return { closed: rows.length, zero_touch: zero, pct: pct(zero, rows.length) };
  };
  return dates.map((date) => {
    const rows = closed.filter((r) => vnDate(Date.parse(r.closed_at)) === date);
    const all = share(rows);
    const byWorker = Object.fromEntries(WORKERS.map((w) => [w, share(rows.filter((r) => workerOf(r) === w))])) as Record<Worker, Share>;
    const touched = rows.filter((r) => firstTouch.has(r.id)).slice(0, TOUCHED_LIST).map((r) => {
      const e = firstTouch.get(r.id)!;
      return { request: requestCode(r.id), project: r.project_id, by: e.actor, kind: e.kind, at: e.created_at };
    });
    return { date, ...all, met: all.pct === null ? null : all.pct >= ZERO_TOUCH_TARGET_PCT, ...hubShare(byWorker.hub.closed, all.closed), by_worker: byWorker, touched };
  });
}

/** The last `days` Vietnam days up to today, newest first; hub-wide or one project. Team only. */
export async function zeroTouchDaily(ctx: Ctx, query: ZeroTouchQuery = {}) {
  if (!isStaff(ctx)) throw forbidden();
  const now = query.now ?? Date.now();
  const days = Math.min(ZERO_TOUCH_MAX_DAYS, Math.max(1, Math.floor(Number(query.days)) || ZERO_TOUCH_DEFAULT_DAYS));
  const project = query.project?.trim() || null;
  const dates = Array.from({ length: days }, (_, i) => vnDate(now - i * DAY));
  const start = new Date(Date.parse(`${dates[days - 1]}T00:00:00+07:00`)).toISOString();
  const end = new Date(Date.parse(`${dates[0]}T00:00:00+07:00`) + DAY).toISOString();
  const scope = project ? ' AND r.project_id = ?' : '';
  const binds = project ? [project] : [];
  const last = (col: string) => `(SELECT e.${col} FROM events e WHERE e.request_id = r.id AND e.kind = 'action:deliver' ORDER BY e.created_at DESC, e.id DESC LIMIT 1)`;
  const [closed, events] = await Promise.all([
    ctx.env.DB.prepare(
      `SELECT r.id, r.project_id, r.closed_at, ${last('actor')} AS deliverer, ${last('actor_kind')} AS deliverer_kind
         FROM requests r WHERE r.status = 'accepted' AND r.closed_at >= ? AND r.closed_at < ?${scope} ORDER BY r.closed_at, r.id`,
    ).bind(start, end, ...binds).all<ClosedRow>(),
    // Only what could be a person's: agent and system events never are; names and wording are read in isMachine.
    ctx.env.DB.prepare(
      `SELECT e.request_id, e.actor, e.actor_kind, e.kind, substr(e.detail, 1, 300) AS detail, e.created_at
         FROM events e JOIN requests r ON r.id = e.request_id
        WHERE r.status = 'accepted' AND r.closed_at >= ? AND r.closed_at < ?${scope}
          AND e.created_at <= r.closed_at AND e.kind NOT LIKE 'created%' AND e.actor_kind NOT IN ('agent', 'system')
        ORDER BY e.created_at, e.id`,
    ).bind(start, end, ...binds).all<TouchEvent>(),
  ]);
  const out = zeroTouchDays(closed.results, events.results, dates);
  const sum = out.reduce((s, d) => ({ closed: s.closed + d.closed, zero: s.zero + d.zero_touch, hub: s.hub + d.hub_closed }), { closed: 0, zero: 0, hub: 0 });
  const totalPct = pct(sum.zero, sum.closed);
  return {
    project, target_pct: ZERO_TOUCH_TARGET_PCT, hub_share_target_pct: HUB_SHARE_TARGET_PCT, days_count: days, timezone: 'GMT+7',
    total: { closed: sum.closed, zero_touch: sum.zero, pct: totalPct, met: totalPct === null ? null : totalPct >= ZERO_TOUCH_TARGET_PCT, ...hubShare(sum.hub, sum.closed) },
    days: out,
    rule: 'human touch = an event by a person (not an agent, system or hub actor) other than the creation, up to the close; worker = the last deliverer; hub share = requests the hub delivered last over the requests accepted that day',
  };
}
