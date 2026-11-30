// Completion forecast of an open request (RT-0518 A5): pure statistics over the real cycle time of finished requests,
// no model call. Definitions (also in docs/METRICS.md "Dự báo xong"):
// - cycle time = from the start of work (the approval decision `decided_at`, which a re-approval after a reopen moves
//   forward; `started_at` when it was started without one; the creation time when neither is set) to the delivery
//   (`delivered_at`, the latest one, or `closed_at` when it closed without one);
// - sample = requests delivered or accepted (not merged away) whose delivery falls in the last FORECAST_WINDOW_DAYS;
// - pool = same project and type; under MIN_SAMPLE, all projects of the same type; then all projects and types;
// - conditional on the time already spent: only cycles at least as long as the elapsed time count, and what is left of
//   each is the remaining time. The range is P10–P90 of that remainder, linearly interpolated (about 80% of similar
//   requests), P50 the middle.
// Calendar days in Vietnam time: the scheduler has no holiday calendar either (schedule.ts only skips Sundays when it
// lays hours out, which is not a duration helper).
import type { ForecastDto } from '../forecastDto';
import type { Status } from '../shared';
import type { Ctx } from './context';
import { loadRow } from './requests';

export const FORECAST_WINDOW_DAYS = 90;
/** A pool smaller than this falls back to the wider one. */
export const MIN_SAMPLE = 8;
/** Cycles still longer than the elapsed time needed for a range; fewer, and the next pool is tried. */
export const MIN_CONDITIONAL = 8;
/** Finished cycles read at most (the window is 90 days; this only bounds a runaway table). */
export const MAX_SAMPLES = 5000;
const OPEN: readonly Status[] = ['submitted', 'needs_info', 'approved', 'in_progress'];
const DAY_MS = 86_400_000;
const VN_MS = 7 * 3_600_000;

export interface CycleSample { project_id: string; type: string; ms: number }
export interface ForecastSubject {
  project_id: string; type: string; status: Status;
  /** Start of work (epoch ms), null while it has not started (submitted, waiting for information). */
  start: number | null;
  told_planned_date: string | null; desired_date: string | null;
}
type Times = { decided_at?: unknown; started_at?: unknown; created_at?: unknown; delivered_at?: unknown; closed_at?: unknown };

const ms = (value: unknown): number | null => {
  if (typeof value !== 'string' || value === '') return null;
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? null : parsed;
};

/** Start of work: the (latest) approval, else the start; null when neither happened. */
export function workStart(row: Times): number | null {
  return ms(row.decided_at) ?? ms(row.started_at);
}

/** One finished request's cycle time in ms, null when its times do not make one. */
export function cycleMs(row: Times): number | null {
  const start = workStart(row) ?? ms(row.created_at);
  const end = ms(row.delivered_at) ?? ms(row.closed_at);
  if (start === null || end === null || end < start) return null;
  return end - start;
}

/** Calendar day (YYYY-MM-DD) in Vietnam time. */
const vnDay = (at: number): string => new Date(at + VN_MS).toISOString().slice(0, 10);
/**
 * Percentile with linear interpolation between closest ranks (p in 0–100). Nearest rank would make P10 the minimum of
 * any sample of ten or fewer, which overstates "80% inside the range".
 */
export function interpolated(values: number[], p: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  const pos = (p / 100) * (sorted.length - 1);
  const lo = Math.floor(pos);
  const hi = Math.min(sorted.length - 1, lo + 1);
  return sorted[lo]! + (sorted[hi]! - sorted[lo]!) * (pos - lo);
}

const ddmm = (date: string): string => `${date.slice(8, 10)}/${date.slice(5, 7)}`;

const POOLS: Array<{ basis: ForecastDto['basis']; by_type: boolean; keep: (s: CycleSample, r: ForecastSubject) => boolean }> = [
  { basis: 'project', by_type: true, keep: (s, r) => s.project_id === r.project_id && s.type === r.type },
  { basis: 'all', by_type: true, keep: (s, r) => s.type === r.type },
  { basis: 'all', by_type: false, keep: () => true },
];

/**
 * The forecast of one request from finished cycles, or null when the request is not open or no pool holds enough
 * similar cycles still longer than the time already spent. Pure, so the statistics are tested without a database.
 */
export function forecast(subject: ForecastSubject, samples: CycleSample[], now: number): ForecastDto | null {
  if (!OPEN.includes(subject.status)) return null;
  const elapsed = subject.start === null ? 0 : Math.max(0, now - subject.start);
  for (const pool of POOLS) {
    const cycles = samples.filter((s) => pool.keep(s, subject)).map((s) => s.ms);
    if (cycles.length < MIN_SAMPLE) continue;
    const left = cycles.filter((c) => c >= elapsed).map((c) => c - elapsed);
    if (left.length < MIN_CONDITIONAL) continue;
    const at = (p: number): string => vnDay(now + interpolated(left, p));
    const low = at(10);
    const mid = at(50);
    const high = at(90);
    const target = subject.told_planned_date ?? subject.desired_date;
    const targetKind = subject.told_planned_date ? 'told' : subject.desired_date ? 'desired' : null;
    const late = target !== null && mid > target;
    const whose = targetKind === 'told' ? 'ngày đã hẹn' : 'ngày mong muốn';
    const reason = !late ? '' : low > target
      ? `Ngay cả mốc sớm của dự báo (${ddmm(low)}) đã sau ${whose} ${ddmm(target)}.`
      : `Một nửa số yêu cầu tương tự cần đến ${ddmm(mid)} hoặc lâu hơn, sau ${whose} ${ddmm(target)}.`;
    return {
      low_date: low, p50_date: mid, high_date: high, sample_size: left.length, basis: pool.basis, by_type: pool.by_type,
      window_days: FORECAST_WINDOW_DAYS, elapsed_days: Math.round((elapsed / DAY_MS) * 10) / 10,
      late, late_reason: reason, target_date: target, target_kind: targetKind,
    };
  }
  return null;
}

/**
 * GET /api/requests/:id/forecast: the request as the actor may see it (owner, or a partner of its organisation, like
 * the planned date), and the finished cycles of the window in one query.
 */
export async function loadForecast(ctx: Ctx, id: number, now = Date.now()): Promise<{ forecast: ForecastDto | null }> {
  const row = await loadRow(ctx, id);
  const since = new Date(now - FORECAST_WINDOW_DAYS * DAY_MS).toISOString();
  const { results } = await ctx.env.DB.prepare(
    `SELECT project_id, type, decided_at, started_at, created_at, delivered_at, closed_at FROM requests
     WHERE status IN ('delivered', 'accepted') AND merged_into IS NULL AND (delivered_at >= ? OR (delivered_at IS NULL AND closed_at >= ?))
     ORDER BY COALESCE(delivered_at, closed_at) DESC LIMIT ?`,
  ).bind(since, since, MAX_SAMPLES).all<Record<string, unknown>>();
  const samples: CycleSample[] = [];
  for (const r of results) {
    const cycle = cycleMs(r);
    if (cycle !== null) samples.push({ project_id: r.project_id as string, type: r.type as string, ms: cycle });
  }
  const subject: ForecastSubject = {
    project_id: row.project_id as string, type: row.type as string, status: row.status as Status,
    // A request waiting for approval (new, or reopened) has not started its cycle: its old times do not count.
    start: row.status === 'submitted' ? null : workStart(row),
    told_planned_date: (row.told_planned_date as string | null) ?? null, desired_date: (row.desired_date as string | null) ?? null,
  };
  const result = forecast(subject, samples, now);
  // The hub-wide count says how much work other organisations finished: only the owner sees it.
  if (result && result.basis === 'all' && ctx.actor.kind !== 'owner') result.sample_size = null;
  return { forecast: result };
}
