// Pure calculations of the delivery performance report (RT-0161): rows in, report figures out. No I/O here, so every
// figure can be tested on hand-made histories.
import {
  ACTIONS, STATUS_LABELS, WAITING_LABELS, rateMetric,
  type Action, type CostPerRequest, type MetricId, type MetricValue, type Status, type WaitSide, type WaitingOn, type WeekPoint,
} from '../shared';

import { DISPATCH_NOTE } from './cloudDispatch';

export const HOUR = 3_600_000;
export const DAY = 24 * HOUR;
const WEEK = 7 * DAY;
/** Vietnam is UTC+7 all year; weeks and calendar dates are read there. */
const VN_OFFSET = 7 * HOUR;

export interface PerfRequestRow {
  id: number; type: string; created_at: string; started_at: string | null; delivered_at: string | null;
  planned_date: string | null; desired_date: string | null;
}
export interface PerfEventRow { request_id: number; kind: string; detail: string; created_at: string }
export interface PerfLogRow { request_id: number; hours: number | null; amount_vnd: number }

export interface PerfInput {
  requests: PerfRequestRow[];
  events: PerfEventRow[];
  logs: PerfLogRow[];
  /** Window [start, end) in epoch ms; `now` caps intervals still open. */
  start: number; end: number; now: number;
  billing: boolean;
}

export interface PerfFigures {
  counts: { created: number; delivered: number; accepted: number };
  metrics: Record<MetricId, MetricValue>;
  wip_now: number;
  waiting: { owner: WaitSide; partner: WaitSide; scheduled: WaitSide; session: WaitSide; hub: WaitSide };
  cost: CostPerRequest | null;
  series: WeekPoint[];
}

// ---------- small numeric helpers ----------

export function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

/** Nearest-rank percentile (p in 0–100). */
export function percentile(values: number[], p: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))]!;
}

/** Start (epoch ms) of the Monday-based week, in Vietnam time, that holds `ms`. */
export function weekStart(ms: number): number {
  const localDay = Math.floor((ms + VN_OFFSET) / DAY);
  const monday = localDay - ((localDay + 3) % 7); // 1970-01-01 was a Thursday
  return monday * DAY - VN_OFFSET;
}

/** The Vietnam calendar date (YYYY-MM-DD) of an instant. */
export const vnDate = (ms: number): string => new Date(ms + VN_OFFSET).toISOString().slice(0, 10);

const inWindow = (ms: number | null | undefined, start: number, end: number): ms is number =>
  typeof ms === 'number' && ms >= start && ms < end;

// ---------- one request's history ----------

const LABEL_TO_STATUS = new Map<string, Status>(Object.entries(STATUS_LABELS).map(([s, label]) => [label, s as Status]));
const ACTION_DEFAULT: Partial<Record<Action, Status>> = {
  approve: 'approved', reject: 'rejected', request_info: 'needs_info', start: 'in_progress', deliver: 'delivered',
  accept: 'accepted', reopen: 'in_progress', cancel: 'cancelled', resubmit: 'submitted',
};

/** The status an action event moved to: read from its "A → B" detail, else the action's usual target. */
function targetOf(action: Action, detail: string): Status | null {
  const tail = detail.split('→').pop()?.replace(/\s*\(.*\)\s*$/, '').trim() ?? '';
  return LABEL_TO_STATUS.get(tail) ?? ACTION_DEFAULT[action] ?? null;
}

const WAIT_PREFIX: [WaitingOn, string][] = (Object.entries(WAITING_LABELS) as [WaitingOn, string][]).map(([on, label]) => [on, `${label}:`]);

/** `held`: a "scheduled" wait that is only a cloud session's claim (DISPATCH_NOTE), not a real appointed time (RT-1047). */
export interface Wait { on: WaitingOn; from: number; to: number; held?: boolean }

export interface History {
  row: PerfRequestRow;
  created: number;
  /** Status changes in time order, starting with the state the request was created in. */
  transitions: { at: number; to: Status }[];
  approved: number | null;
  firstStart: number | null;
  delivers: number[];
  /** Reopens (or "not yet, redo") that came after a delivery. */
  reworks: number[];
  /** The last move to "accepted", if the request is accepted at the end of the data. */
  accepted: number | null;
  waits: Wait[];
}

export function buildHistory(row: PerfRequestRow, events: PerfEventRow[], until: number): History {
  const created = Date.parse(row.created_at);
  const ownerDirect = events.some((e) => e.kind === 'created_owner_direct');
  const h: History = {
    row, created, transitions: [{ at: created, to: ownerDirect ? 'approved' : 'submitted' }],
    approved: ownerDirect ? created : null, firstStart: null, delivers: [], reworks: [], accepted: null, waits: [],
  };
  let open: { on: WaitingOn; from: number; held: boolean } | null = null;
  const closeWait = (at: number): void => {
    if (open) h.waits.push({ on: open.on, from: open.from, to: Math.max(open.from, at), held: open.held });
    open = null;
  };
  for (const e of events) {
    const at = Date.parse(e.created_at);
    if (e.kind === 'waiting') {
      closeWait(at);
      const side = WAIT_PREFIX.find(([, prefix]) => e.detail.startsWith(prefix))?.[0];
      if (side) open = { on: side, from: at, held: side === 'scheduled' && e.detail.startsWith(`${WAITING_LABELS.scheduled}: ${DISPATCH_NOTE}`) };
      continue;
    }
    if (e.kind === 'resumed' || e.kind === 'answered') { closeWait(at); continue; }
    if (!e.kind.startsWith('action:')) continue;
    const action = e.kind.slice('action:'.length) as Action;
    if (!ACTIONS.includes(action)) continue;
    closeWait(at);
    const to = targetOf(action, e.detail);
    if (to) h.transitions.push({ at, to });
    if (action === 'approve' && h.approved === null) h.approved = at;
    if (action === 'start' && h.firstStart === null) h.firstStart = at;
    if (action === 'deliver') h.delivers.push(at);
    if (action === 'reopen' && h.delivers.length > 0) h.reworks.push(at);
  }
  closeWait(until);
  if (h.firstStart === null && row.started_at) {
    const started = Date.parse(row.started_at);
    if (started < until) h.firstStart = started;
  }
  if (h.delivers.length === 0 && row.delivered_at) {
    const delivered = Date.parse(row.delivered_at);
    if (delivered < until) h.delivers.push(delivered);
  }
  const last = h.transitions[h.transitions.length - 1]!;
  if (last.to === 'accepted') h.accepted = last.at;
  return h;
}

/** The status a request was in at instant `t` (null before it existed). */
export function statusAt(h: History, t: number): Status | null {
  let status: Status | null = null;
  for (const tr of h.transitions) {
    if (tr.at > t) break;
    status = tr.to;
  }
  return status;
}

/** Milliseconds the request spent in `status` within [a, b). */
function timeIn(h: History, status: Status, a: number, b: number): number {
  let total = 0;
  h.transitions.forEach((tr, i) => {
    if (tr.to !== status) return;
    const next = h.transitions[i + 1]?.at ?? b;
    total += Math.max(0, Math.min(next, b) - Math.max(tr.at, a));
  });
  return total;
}

const isWip = (status: Status | null): boolean => status === 'approved' || status === 'in_progress';
const firstDeliverAfter = (h: History, t: number): number | null => h.delivers.find((d) => d >= t) ?? null;

// ---------- the report ----------

function duration(id: MetricId, hours: number[]): MetricValue {
  const value = median(hours);
  return { value, p85: percentile(hours, 85), n: hours.length, rating: rateMetric(id, value) };
}

function ratio(id: MetricId, hits: number, n: number): MetricValue {
  const value = n > 0 ? hits / n : null;
  return { value, n, rating: rateMetric(id, value) };
}

function waitSide(waits: Wait[], on: WaitingOn, start: number, end: number, held = false): WaitSide {
  const spans = waits.filter((w) => w.on === on && (on !== 'scheduled' || Boolean(w.held) === held))
    .map((w) => Math.max(0, Math.min(w.to, end) - Math.max(w.from, start)))
    .filter((ms) => ms > 0)
    .map((ms) => ms / HOUR);
  return { hours: spans.reduce((s, v) => s + v, 0), count: spans.length, median_hours: median(spans) };
}

export function computePerformance(input: PerfInput): PerfFigures {
  const { start, end, now } = input;
  const until = Math.min(end, now);
  const byRequest = new Map<number, PerfEventRow[]>();
  for (const e of input.events) {
    const list = byRequest.get(e.request_id) ?? [];
    list.push(e);
    byRequest.set(e.request_id, list);
  }
  const histories = input.requests.map((row) => buildHistory(row, byRequest.get(row.id) ?? [], until));
  const weeks = (end - start) / WEEK;

  const lead: number[] = []; const cycle: number[] = []; const approveDeliver: number[] = []; const restore: number[] = [];
  let deliveries = 0; let deliveredReqs = 0; let reworkedReqs = 0; let acceptedReqs = 0; let firstPassReqs = 0;
  let planned = 0; let plannedOk = 0; let desired = 0; let desiredOk = 0;
  const firstDelivered: History[] = [];
  for (const h of histories) {
    deliveries += h.delivers.filter((d) => inWindow(d, start, end)).length;
    if (h.delivers.some((d) => inWindow(d, start, end))) {
      deliveredReqs += 1;
      if (h.reworks.some((r) => r < end && h.delivers.some((d) => inWindow(d, start, end) && d < r))) reworkedReqs += 1;
    }
    if (inWindow(h.accepted, start, end)) {
      acceptedReqs += 1;
      lead.push((h.accepted - h.created) / HOUR);
      if (!h.reworks.some((r) => r < end)) firstPassReqs += 1;
    }
    const first = h.delivers[0];
    if (!inWindow(first, start, end)) continue;
    firstDelivered.push(h);
    if (h.firstStart !== null) {
      const d = firstDeliverAfter(h, h.firstStart);
      if (d !== null) cycle.push((d - h.firstStart) / HOUR);
    }
    if (h.approved !== null) approveDeliver.push((first - h.approved) / HOUR);
    if (h.row.type === 'bug') restore.push((first - h.created) / HOUR);
    const day = vnDate(first);
    if (h.row.planned_date) { planned += 1; if (day <= h.row.planned_date.slice(0, 10)) plannedOk += 1; }
    if (h.row.desired_date) { desired += 1; if (day <= h.row.desired_date.slice(0, 10)) desiredOk += 1; }
  }

  const wipNow = histories.filter((h) => isWip(statusAt(h, until - 1))).length;
  const throughput = weeks > 0 ? acceptedReqs / weeks : 0;
  const allWaits = histories.flatMap((h) => h.waits);
  const waiting = {
    owner: waitSide(allWaits, 'owner', start, until),
    partner: waitSide(allWaits, 'partner', start, until),
    scheduled: waitSide(allWaits, 'scheduled', start, until),
    session: waitSide(allWaits, 'scheduled', start, until, true),
    hub: waitSide(allWaits, 'hub', start, until),
  };
  const workingHours = histories.reduce((s, h) => s + timeIn(h, 'in_progress', start, until), 0) / HOUR;
  const personWait = waiting.owner.hours + waiting.partner.hours;
  const waitShare = workingHours > 0 ? Math.min(1, personWait / workingHours) : null;
  const wipWeeks = throughput > 0 ? wipNow / throughput : wipNow > 0 ? Number.POSITIVE_INFINITY : 0;
  const frequency = weeks > 0 ? deliveries / weeks : 0;

  const metrics: Record<MetricId, MetricValue> = {
    lead_time: duration('lead_time', lead),
    cycle_time: duration('cycle_time', cycle),
    throughput: { value: throughput, n: acceptedReqs, rating: rateMetric('throughput', throughput) },
    wip_weeks: {
      value: Number.isFinite(wipWeeks) ? wipWeeks : null, n: wipNow,
      rating: Number.isFinite(wipWeeks) ? rateMetric('wip_weeks', wipWeeks) : 'low',
    },
    waiting_share: { value: waitShare, n: waiting.owner.count + waiting.partner.count, rating: rateMetric('waiting_share', waitShare) },
    delivery_frequency: { value: frequency, n: deliveries, rating: rateMetric('delivery_frequency', frequency) },
    approve_to_deliver: duration('approve_to_deliver', approveDeliver),
    rework_rate: ratio('rework_rate', reworkedReqs, deliveredReqs),
    restore_time: duration('restore_time', restore),
    on_time_planned: ratio('on_time_planned', plannedOk, planned),
    on_time_desired: ratio('on_time_desired', desiredOk, desired),
    first_pass: ratio('first_pass', firstPassReqs, acceptedReqs),
  };

  return {
    counts: {
      created: histories.filter((h) => inWindow(h.created, start, end)).length,
      delivered: deliveredReqs, accepted: acceptedReqs,
    },
    metrics, wip_now: wipNow, waiting,
    cost: input.billing ? costOf(firstDelivered, input.logs) : null,
    series: weeklySeries(histories, start, end, until),
  };
}

/** Logged labor and design only (the loader filters the kinds); requests without any log are counted apart. */
function costOf(delivered: History[], logs: PerfLogRow[]): CostPerRequest {
  const byRequest = new Map(logs.map((l) => [l.request_id, l]));
  const logged = delivered.map((h) => byRequest.get(h.row.id)).filter((l): l is PerfLogRow => l !== undefined && l.amount_vnd > 0);
  const amounts = logged.map((l) => l.amount_vnd);
  const total = amounts.reduce((s, v) => s + v, 0);
  const hours = logged.reduce((s, l) => s + (l.hours ?? 0), 0);
  return {
    delivered: delivered.length, with_logs: logged.length, total_vnd: total,
    avg_vnd: logged.length > 0 ? Math.round(total / logged.length) : null,
    median_vnd: median(amounts) === null ? null : Math.round(median(amounts)!),
    avg_hours: logged.length > 0 ? hours / logged.length : null,
  };
}

function weeklySeries(histories: History[], start: number, end: number, until: number): WeekPoint[] {
  const points: WeekPoint[] = [];
  for (let w = weekStart(start); w < end; w += WEEK) {
    const a = Math.max(w, start); const b = Math.min(w + WEEK, end);
    const cycle: number[] = []; const lead: number[] = [];
    let deliveries = 0; let accepted = 0; let reworked = 0;
    for (const h of histories) {
      deliveries += h.delivers.filter((d) => d >= a && d < b).length;
      reworked += h.reworks.filter((r) => r >= a && r < b).length;
      if (h.accepted !== null && h.accepted >= a && h.accepted < b) { accepted += 1; lead.push((h.accepted - h.created) / HOUR); }
      const first = h.delivers[0];
      if (first !== undefined && first >= a && first < b && h.firstStart !== null) {
        const d = firstDeliverAfter(h, h.firstStart);
        if (d !== null) cycle.push((d - h.firstStart) / HOUR);
      }
    }
    const at = Math.min(b, until) - 1;
    points.push({
      week: vnDate(w), deliveries, accepted, reworked,
      wip_end: histories.filter((h) => isWip(statusAt(h, at))).length,
      median_cycle_hours: median(cycle), median_lead_hours: median(lead),
    });
  }
  return points;
}
