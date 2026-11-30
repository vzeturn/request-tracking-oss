// Pure maths of the autonomy board (RT-0505): histories in, one week's six metrics out. Definitions: autonomyDefs.ts.
import { STATUS_LABELS } from '../shared';
import { HOUR, median, percentile, type History, type Wait } from './performanceCalc';

/**
 * Whether an action event moves the request to "accepted" (Hoàn tất): an accept, or any action whose detail's last
 * "→" segment (parenthetical note stripped) is the accepted label, e.g. a delivery "Đang xử lý → Hoàn tất (đã tự kiểm tra)"
 * that closes the request by itself. Mirrors performanceCalc.targetOf; docs/METRICS.md holds the SQL twin.
 */
export function movesToAccepted(kind: string, detail: string): boolean {
  if (kind === 'action:accept') return true;
  const tail = detail.split('→').pop()?.replace(/\s*\(.*\)\s*$/, '').trim() ?? '';
  return tail === STATUS_LABELS.accepted;
}

export const WAIT_SIDES = ['owner', 'partner', 'hub', 'scheduled'] as const;
export type WaitSideId = (typeof WAIT_SIDES)[number];

/** What the calculation needs of one request: its history plus who did what. */
export interface AutonomyItem {
  project_id: string;
  history: History;
  incident: boolean;
  /** AI acceptance check actor accepted (time) / reopened (time) events, in order. */
  aiAccepts: number[];
  aiSendBacks: number[];
  /** Times of deliveries that themselves moved the request to accepted (self-verified, no person). */
  directDelivers: number[];
}

export interface WaitFigure { hours: number; count: number; mean_hours: number | null }
export interface AutonomyMetrics {
  mttr: { n: number; mean_hours: number | null; median_hours: number | null };
  rework: { closed: number; reopened: number; sent_back: number; rate: number | null };
  waiting: Record<WaitSideId, WaitFigure>;
  lead_time: { n: number; median_hours: number | null; p90_hours: number | null };
  ai_cost: { closed: number; ai_cost_vnd: number; per_completed_vnd: number | null; ai_usage_usd: number | null; usd_per_completed: number | null };
  self_accept: { deliveries: number; direct_complete: number; ai_acceptor: number; ai_accepted: number; rate: number | null };
}

const round = (value: number | null, digits: number): number | null => {
  if (value === null) return null;
  const f = 10 ** digits;
  return Math.round(value * f) / f;
};
const hours = (ms: number): number => ms / HOUR;
const inside = (t: number, start: number, end: number): boolean => t >= start && t < end;

function waitFigure(waits: Wait[], on: WaitSideId, start: number, end: number): WaitFigure {
  const spans = waits.filter((w) => w.on === on)
    .map((w) => Math.max(0, Math.min(w.to, end) - Math.max(w.from, start)))
    .filter((ms) => ms > 0);
  const total = spans.reduce((s, v) => s + v, 0);
  return { hours: round(hours(total), 2)!, count: spans.length, mean_hours: spans.length ? round(hours(total) / spans.length, 2) : null };
}

/** One week [start, end): items of the scope, the AI work-log spend of that scope and (hub-wide only) the usage cost. */
export function computeWeek(items: AutonomyItem[], start: number, end: number, aiCostVnd: number, usageUsd: number | null): AutonomyMetrics {
  const mttr: number[] = [];
  const lead: number[] = [];
  let reopened = 0;
  let sentBack = 0;
  let closed = 0;
  let deliveries = 0;
  let direct = 0;
  let viaAcceptor = 0;
  const waits: Wait[] = [];
  for (const { history: h, incident, aiAccepts, aiSendBacks, directDelivers } of items) {
    waits.push(...h.waits);
    const first = h.delivers[0];
    if (incident && first !== undefined && inside(first, start, end)) mttr.push(hours(first - h.created));
    if (h.accepted !== null && inside(h.accepted, start, end)) {
      closed += 1;
      lead.push(hours(h.accepted - h.created));
      if (h.reworks.some((t) => t < h.accepted!)) reopened += 1;
      if (aiSendBacks.some((t) => t < h.accepted!)) sentBack += 1;
    }
    h.delivers.forEach((d, i) => {
      if (!inside(d, start, end)) return;
      deliveries += 1;
      const next = h.delivers[i + 1] ?? Number.POSITIVE_INFINITY;
      if (directDelivers.includes(d)) direct += 1;
      else if (aiAccepts.some((t) => t >= d && t < next)) viaAcceptor += 1;
    });
  }
  const mean = mttr.length ? mttr.reduce((s, v) => s + v, 0) / mttr.length : null;
  return {
    mttr: { n: mttr.length, mean_hours: round(mean, 2), median_hours: round(median(mttr), 2) },
    rework: { closed, reopened, sent_back: sentBack, rate: closed ? round(reopened / closed, 4) : null },
    waiting: Object.fromEntries(WAIT_SIDES.map((on) => [on, waitFigure(waits, on, start, end)])) as Record<WaitSideId, WaitFigure>,
    lead_time: { n: lead.length, median_hours: round(median(lead), 2), p90_hours: round(percentile(lead, 90), 2) },
    ai_cost: {
      closed, ai_cost_vnd: aiCostVnd, per_completed_vnd: closed ? Math.round(aiCostVnd / closed) : null,
      ai_usage_usd: round(usageUsd, 6), usd_per_completed: usageUsd !== null && closed ? round(usageUsd / closed, 6) : null,
    },
    self_accept: {
      deliveries, direct_complete: direct, ai_acceptor: viaAcceptor, ai_accepted: direct + viaAcceptor,
      rate: deliveries ? round((direct + viaAcceptor) / deliveries, 4) : null,
    },
  };
}

/**
 * Hours the items spent in `status` inside [start, end), from their status transitions (an open span runs to `end`).
 * Used for time "Cần bổ sung thông tin" (waiting on the requester), which is a status, not a waiting_on side.
 */
export function hoursInStatus(items: AutonomyItem[], status: string, start: number, end: number): number {
  let total = 0;
  for (const { history: h } of items) {
    h.transitions.forEach((t, i) => {
      if (t.to !== status) return;
      const to = h.transitions[i + 1]?.at ?? end;
      total += Math.max(0, Math.min(to, end) - Math.max(t.at, start));
    });
  }
  return round(hours(total), 2)!;
}

/** ISO 8601 week label ("2026-W47") of a Vietnam calendar date given as YYYY-MM-DD (a Monday here). */
export function isoWeekLabel(date: string): string {
  const d = new Date(`${date}T00:00:00Z`);
  const day = (d.getUTCDay() + 6) % 7; // Monday = 0
  d.setUTCDate(d.getUTCDate() - day + 3); // the Thursday of this week decides the year
  const year = d.getUTCFullYear();
  const jan4 = new Date(Date.UTC(year, 0, 4));
  const week = 1 + Math.round(((d.getTime() - jan4.getTime()) / 86_400_000 - 3 + ((jan4.getUTCDay() + 6) % 7)) / 7);
  return `${year}-W${String(week).padStart(2, '0')}`;
}
