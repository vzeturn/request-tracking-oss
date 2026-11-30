import type { Env } from '../env';
import { isFirstAccepted, type Outcome } from './outcomeLedger';

/**
 * Target metrics of the dispatch over a window (RT-1049): the ones an experiment is judged by. Pure `judge` compares a trial
 * window with the baseline before it; `windowMetrics` reads the window from the outcome ledger (RT-1043) and the requests.
 */
export interface Metrics {
  /** Settled hand-overs in the window; below MIN_SAMPLES a verdict is `insufficient`. */
  samples: number;
  /** Share of settled hand-overs where the session never touched the request, percent. */
  empty_pct: number | null;
  /** Measured cost per first-time-accepted request, USD. */
  cost_per_first_accepted_usd: number | null;
  /** Share of delivered hand-overs reopened afterwards, percent. */
  rework_pct: number | null;
  /** 90th percentile hours from approval to delivery of the requests delivered in the window. */
  lead_p90_hours: number | null;
  lead_samples: number;
}

export const MIN_SAMPLES = 5;
/** A trial is worse when a metric moves against the baseline by more than this (percentage points, or relative for cost and lead time). */
export const GUARD = { empty_pts: 5, rework_pts: 5, cost_rel: 0.25, lead_rel: 0.25 } as const;
const HOUR_MS = 3_600_000;

type Row = { outcome: Outcome; rework: number; failed_rounds: number; cost_usd: number };
const pct = (n: number, d: number): number | null => (d > 0 ? Math.round((n / d) * 1000) / 10 : null);
const round2 = (n: number): number => Math.round(n * 100) / 100;

/** Nearest-rank percentile of a sample; null when empty. */
export function percentile(values: readonly number[], p: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))] ?? null;
}

/** Pure: the metrics of settled ledger rows and lead times (hours). */
export function metricsOf(rows: readonly Row[], leadHours: readonly number[]): Metrics {
  const delivered = rows.filter((r) => r.outcome === 'delivered');
  const measured = rows.filter((r) => r.cost_usd > 0);
  const accepted = measured.filter(isFirstAccepted).length;
  const cost = measured.reduce((s, r) => s + r.cost_usd, 0);
  const p90 = percentile(leadHours, 90);
  return {
    samples: rows.length,
    empty_pct: pct(rows.filter((r) => r.outcome === 'empty').length, rows.length),
    cost_per_first_accepted_usd: accepted > 0 ? round2(cost / accepted) : null,
    rework_pct: pct(delivered.filter((r) => r.rework === 1).length, delivered.length),
    lead_p90_hours: p90 === null ? null : round2(p90),
    lead_samples: leadHours.length,
  };
}

/** Reads the metrics of the window [fromMs, toMs). */
export async function windowMetrics(env: Env, fromMs: number, toMs: number): Promise<Metrics> {
  const from = new Date(fromMs).toISOString();
  const to = new Date(toMs).toISOString();
  const [{ results: rows }, { results: leads }] = await Promise.all([
    env.DB.prepare(
      "SELECT outcome, rework, failed_rounds, cost_usd FROM dispatch_outcomes WHERE granted_at >= ?1 AND granted_at < ?2 AND outcome <> 'open'",
    ).bind(from, to).all<Row>(),
    env.DB.prepare(
      "SELECT decided_at, delivered_at FROM requests WHERE delivered_at >= ?1 AND delivered_at < ?2 AND decided_at IS NOT NULL AND decided_at <> ''",
    ).bind(from, to).all<{ decided_at: string; delivered_at: string }>(),
  ]);
  const hours = leads.map((l) => (Date.parse(l.delivered_at) - Date.parse(l.decided_at)) / HOUR_MS).filter((h) => Number.isFinite(h) && h >= 0);
  return metricsOf(rows, hours);
}

export type Verdict = 'worse' | 'ok' | 'insufficient';
export interface Judgement { verdict: Verdict; reasons: string[] }

/**
 * Pure: a trial against its baseline. `insufficient` when the trial holds fewer than MIN_SAMPLES settled hand-overs; a metric
 * missing on either side is not compared. Worse by any one metric is worse.
 */
export function judge(baseline: Metrics, trial: Metrics): Judgement {
  if (trial.samples < MIN_SAMPLES) return { verdict: 'insufficient', reasons: [`mới ${trial.samples}/${MIN_SAMPLES} lượt giao đã chốt`] };
  const reasons: string[] = [];
  const be = baseline.empty_pct;
  const te = trial.empty_pct;
  if (be !== null && te !== null && te - be > GUARD.empty_pts) reasons.push(`phiên rỗng ${be}% → ${te}%`);
  const br = baseline.rework_pct;
  const tr = trial.rework_pct;
  if (br !== null && tr !== null && tr - br > GUARD.rework_pts) reasons.push(`rework ${br}% → ${tr}%`);
  const bc = baseline.cost_per_first_accepted_usd;
  const tc = trial.cost_per_first_accepted_usd;
  if (bc !== null && bc > 0 && tc !== null && tc > bc * (1 + GUARD.cost_rel)) reasons.push(`chi phí/yêu cầu nghiệm thu lần đầu $${bc} → $${tc}`);
  const bl = baseline.lead_p90_hours;
  const tl = trial.lead_p90_hours;
  if (bl !== null && bl > 0 && tl !== null && trial.lead_samples >= MIN_SAMPLES && tl > bl * (1 + GUARD.lead_rel)) reasons.push(`p90 lead time ${bl}h → ${tl}h`);
  return reasons.length > 0 ? { verdict: 'worse', reasons } : { verdict: 'ok', reasons: [] };
}
