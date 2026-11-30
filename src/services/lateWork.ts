import type { Env } from '../env';
import { requestCode } from '../shared';
import { INCIDENT } from './cloudDispatch';
import { cloudOffState } from './cloudOff';
import { DEFAULT_TUNING, loadTuning, type DispatchTuning } from './dispatchTuning';
import { OPS_HOLDER } from './opsAgent';
import { finishOwnerAlert, raiseOwnerAlert, settleOwnerAlert } from './ownerAlerts';
import { getSetting, setSetting } from './settings';

/**
 * RT-1437: late work nobody does reaches a person instead of being skipped every round in silence.
 * - incident: an approved incident (high/urgent bug, critical/blocker) nobody started within late_incident_alert_minutes,
 *   whatever the cloud state: with cloud off and a watcher alive, it is the watcher's alone (RT-1434 sat 4 hours).
 * - due: with cloud dispatch off, a due scheduled request no one holds, late_due_alert_minutes past due. The iMac path can
 *   claim it (cloud-first holds nothing back while cloud is off); this only makes sure someone hears when it does not.
 * - machine: a machine holds a live claim on work in motion with no write on the request for machine_idle_release_minutes.
 *   Alerted once it has held it CLAIM_GRACE_MS (a session starting up is left alone); released once per stall when it
 *   has held it the whole threshold. "Held" counts from the first round that saw the stall, so the watcher renewing a
 *   due claim (which resets claimed_at) or claiming again while its sessions hit the 5-hour limit does not hide it.
 *   Claims with recent writes, cloud claims and work waiting on someone or scheduled for later are never touched.
 * The thresholds live in dispatch_tuning (set_dispatch_tuning), with late_alert_until as their expiry.
 * One high alert per round with new findings; each stall of a request is alerted once (again after a write, or a day).
 */
export const LATE_WORK_DEDUPE = 'hub:late_work';
const ALERTED = 'late_work_alerted';
const REMEMBER_MS = 24 * 60 * 60_000;
/** A machine claim younger than this (first seen or claimed) is a session starting up, not a stall: three cron rounds. */
const CLAIM_GRACE_MS = 15 * 60_000;
const SCAN_LIMIT = 50;
const DETAIL_CHARS = 380;

export interface LateWorkLimits { dueMinutes: number; incidentMinutes: number; machineIdleMinutes: number }
export type LateKind = 'incident' | 'due' | 'machine';
export interface LateItem { id: number; kind: LateKind; minutes: number; holder: string; released: boolean; mark: string }
export interface LateWorkResult { items: LateItem[]; fresh: number[]; released: number[] }

/** The thresholds in force: the stored ones until late_alert_until (none = no end), the defaults after it. */
export function lateWorkLimits(tuning: DispatchTuning, now: number): LateWorkLimits {
  const until = tuning.late_alert_until === '' ? Number.POSITIVE_INFINITY : Date.parse(tuning.late_alert_until);
  const t = until > now ? tuning : DEFAULT_TUNING;
  return { dueMinutes: t.late_due_alert_minutes, incidentMinutes: t.late_incident_alert_minutes, machineIdleMinutes: t.machine_idle_release_minutes };
}

interface Row { id: number; updated_at: string; waiting_until: string; claimed_by: string; claim_until: string; claimed_at: string }

const minutesSince = (at: string, now: number): number => Math.max(0, Math.floor((now - Date.parse(at)) / 60_000));
const iso = (ms: number): string => new Date(ms).toISOString();
const latest = (...at: string[]): string => at.reduce((a, b) => (b > a ? b : a), '');

/** Live machine claims on work in motion with no write on the request for the threshold (candidates, not yet judged). */
async function idleMachineClaims(env: Env, now: number, limits: LateWorkLimits): Promise<Row[]> {
  const at = iso(now);
  const cut = iso(now - limits.machineIdleMinutes * 60_000);
  const { results } = await env.DB.prepare(
    `SELECT id, updated_at, waiting_until, claimed_by, claim_until, claimed_at FROM requests
      WHERE status IN ('approved', 'in_progress') AND claimed_by NOT IN ('', 'cloud', ?3) AND claim_until > ?1
        AND (COALESCE(waiting_on, '') = '' OR (waiting_on = 'scheduled' AND waiting_until <> '' AND waiting_until <= ?2))
        AND updated_at <= ?2
      ORDER BY updated_at, id LIMIT ${SCAN_LIMIT}`,
  ).bind(at, cut, OPS_HOLDER).all<Row>();
  return results;
}

/** Releases the exact lease (a holder that renews meanwhile keeps it) and records why. Not activity: updated_at stays. */
async function releaseIdleClaim(env: Env, row: Row, idleMinutes: number, limits: LateWorkLimits, now: number): Promise<boolean> {
  const done = await env.DB.prepare("UPDATE requests SET claimed_by = '', claim_until = '', claim_account = '' WHERE id = ? AND claimed_by = ? AND claim_until = ?")
    .bind(row.id, row.claimed_by, row.claim_until).run();
  if (!(done.meta.changes ?? 0)) return false;
  await env.DB.prepare("INSERT INTO events (request_id, actor, actor_kind, kind, detail, created_at) VALUES (?, 'AI hub (tự kiểm tra)', 'agent', 'machine_claim_released', ?, ?)")
    .bind(row.id, `Nhả quyền giữ của máy ${row.claimed_by}: giữ (gia hạn) lần cuối ${row.claimed_at || 'không rõ'}, lần ghi cuối trên yêu cầu ${row.updated_at}, `
      + `không có tiến độ ${idleMinutes} phút (ngưỡng ${limits.machineIdleMinutes} phút). Yêu cầu trả về hàng chờ cho phiên khác nhận.`, iso(now)).run();
  return true;
}

/** Approved incidents nobody started (status still approved) for the threshold since their last write (the approval). */
async function unstartedIncidents(env: Env, now: number, limits: LateWorkLimits): Promise<LateItem[]> {
  const cut = iso(now - limits.incidentMinutes * 60_000);
  const { results } = await env.DB.prepare(
    `SELECT r.id, r.updated_at, r.waiting_until, r.claimed_by, r.claim_until, r.claimed_at FROM requests r
      WHERE r.status = 'approved' AND ${INCIDENT} AND r.updated_at <= ? ORDER BY r.updated_at, r.id LIMIT ${SCAN_LIMIT}`,
  ).bind(cut).all<Row>();
  const at = iso(now);
  return results.map((row) => ({
    id: row.id, kind: 'incident' as const, minutes: minutesSince(row.updated_at, now), holder: row.claim_until > at ? row.claimed_by : '',
    released: false, mark: `${row.updated_at}|${row.waiting_until}`,
  }));
}

/** With cloud off: due scheduled requests no one holds, the threshold past due. */
async function unclaimedDue(env: Env, now: number, limits: LateWorkLimits): Promise<LateItem[]> {
  const at = iso(now);
  const cut = iso(now - limits.dueMinutes * 60_000);
  const { results } = await env.DB.prepare(
    `SELECT id, updated_at, waiting_until, claimed_by, claim_until, claimed_at FROM requests
      WHERE status = 'in_progress' AND waiting_on = 'scheduled' AND waiting_until <> '' AND waiting_until <= ?2
        AND (claimed_by = '' OR claim_until <= ?1)
      ORDER BY waiting_until, id LIMIT ${SCAN_LIMIT}`,
  ).bind(at, cut).all<Row>();
  return results.map((row) => ({
    id: row.id, kind: 'due' as const, minutes: minutesSince(row.waiting_until, now), holder: '', released: false, mark: `${row.updated_at}|${row.waiting_until}`,
  }));
}

/** Per request, one stall: its progress mark, when this job first saw it, whether it was alerted and released. */
interface Track { mark: string; since: string; alerted?: boolean; released?: boolean }
type Known = Record<string, Track>;

async function loadKnown(env: Env): Promise<Known> {
  const raw = await getSetting(env, ALERTED);
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Known : {};
  } catch (error) {
    console.warn(JSON.stringify({ event: 'late_work_alerted_unreadable', error: String(error).slice(0, 120) }));
    return {};
  }
}

const LABELS: Record<LateKind, string> = {
  incident: 'Sự cố đã duyệt chưa ai bắt đầu',
  due: 'Đến hạn chưa ai nhận (cloud đang tắt, chỉ iMac nhận)',
  machine: 'Máy giữ mà không có tiến độ',
};

function itemText(item: LateItem): string {
  const who = item.kind === 'machine' ? `${item.holder}, ` : item.holder ? `máy ${item.holder} giữ, ` : '';
  return `${requestCode(item.id)} (${who}${item.minutes} phút${item.released ? ', đã nhả' : ''})`;
}

/** The alert detail: the new findings first, by kind, cut to fit the toast, with the count of the rest. */
export function lateWorkDetail(items: LateItem[], fresh: Set<number>): string {
  const ordered = [...items.filter((i) => fresh.has(i.id)), ...items.filter((i) => !fresh.has(i.id))];
  const parts: string[] = [];
  let shown = 0;
  for (const kind of ['incident', 'due', 'machine'] as const) {
    const mine = ordered.filter((i) => i.kind === kind);
    if (mine.length === 0) continue;
    let line = `${LABELS[kind]}:`;
    for (const item of mine) {
      const next = `${line}${line.endsWith(':') ? ' ' : ', '}${itemText(item)}`;
      if ([...parts, next].join('. ').length > DETAIL_CHARS) break;
      line = next;
      shown += 1;
    }
    if (!line.endsWith(':')) parts.push(line);
  }
  const rest = items.length - shown;
  return `${parts.join('. ')}${rest > 0 ? `. Và ${rest} yêu cầu khác.` : '.'}`;
}

/** Cron job (RT-1437): finds late work, releases idle machine claims, and tells the owner once per new finding. */
export async function checkLateWork(env: Env, now: number): Promise<LateWorkResult> {
  const limits = lateWorkLimits(await loadTuning(env), now);
  const at = iso(now);
  const known = await loadKnown(env);
  const next: Known = {};
  const track = (id: number, mark: string): Track => {
    const before = known[String(id)];
    const same = before !== undefined && before.mark === mark && now - Date.parse(before.since) < REMEMBER_MS;
    const entry: Track = same && before ? { ...before } : { mark, since: at };
    next[String(id)] = entry;
    return entry;
  };
  const items: LateItem[] = [];
  const seen = new Set<number>();
  for (const row of await idleMachineClaims(env, now, limits)) {
    seen.add(row.id);
    const mark = `${row.updated_at}|${row.waiting_until}`;
    const entry = track(row.id, mark);
    // Held since the older of this claim and the first round that saw the stall: a renewal that resets claimed_at
    // (due scheduled work, RT-0392) does not restart the clock.
    const heldMs = now - Math.min(Date.parse(row.claimed_at || at), Date.parse(entry.since));
    if (heldMs < CLAIM_GRACE_MS) continue; // a session just took it: give it time to write
    const idle = minutesSince(latest(row.updated_at, row.waiting_until), now);
    let released = false;
    if (heldMs >= limits.machineIdleMinutes * 60_000 && !entry.released) {
      released = await releaseIdleClaim(env, row, idle, limits, now);
      entry.released = released;
    }
    items.push({ id: row.id, kind: 'machine', minutes: idle, holder: row.claimed_by, released, mark });
  }
  const more = [...await unstartedIncidents(env, now, limits), ...((await cloudOffState(env, now)).off ? await unclaimedDue(env, now, limits) : [])];
  for (const item of more) {
    if (seen.has(item.id)) continue;
    seen.add(item.id);
    track(item.id, item.mark);
    items.push(item);
  }
  const fresh: number[] = [];
  for (const item of items) {
    const entry = next[String(item.id)];
    if (entry && !entry.alerted) { entry.alerted = true; fresh.push(item.id); }
  }
  // A stall not seen this round (released, claimed again) is remembered for a day, so it is not alerted twice.
  for (const [id, entry] of Object.entries(known)) {
    if (!(id in next) && now - Date.parse(entry.since) < REMEMBER_MS) next[id] = entry;
  }
  const stored = JSON.stringify(next);
  if (stored !== JSON.stringify(known)) await setSetting(env, ALERTED, stored, at);

  const released = items.filter((i) => i.released).map((i) => i.id);
  if (items.length > 0) {
    console.warn(JSON.stringify({ event: 'late_work', limits, fresh, released, items: items.map((i) => ({ request: requestCode(i.id), kind: i.kind, minutes: i.minutes, holder: i.holder, released: i.released })) }));
  }
  if (fresh.length > 0) {
    // The open toast lists the older findings; the new one replaces it so the owner hears every new finding once.
    await settleOwnerAlert(env, LATE_WORK_DEDUPE, now);
    await raiseOwnerAlert(env, {
      playbook: 'hub_late_work', title: `${items.length} yêu cầu trễ không ai làm`, detail: lateWorkDetail(items, new Set(fresh)), dedupe: LATE_WORK_DEDUPE,
    }, now);
  } else if (items.length === 0) {
    await finishOwnerAlert(env, LATE_WORK_DEDUPE, 'Không còn yêu cầu trễ: sự cố đã có người làm, việc đến hạn đã có máy nhận.', now);
  }
  return { items, fresh, released };
}
