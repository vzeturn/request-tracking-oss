import type { Env } from '../env';
import { DEFAULT_TUNING, loadTuning, type DispatchTuning } from './dispatchTuning';
import { getSetting } from './settings';
import { activeExperiments, logTuning, startExperiment, type Experiment } from './tuningExperiments';
import { knobOf } from './tuningKnobs';
import { windowMetrics, type Metrics } from './tuningMetrics';

/**
 * The cron's side of the closed loop (RT-1049, ADR 0136): looks at the target metrics of the last 7 days, picks the one
 * furthest from its 5-star target and proposes one step of one knob, inside the knob's safe band. One experiment at a
 * time, so what moved the metric is known; a knob + direction that was reverted in the last 7 days is not tried again.
 */
export const TARGETS = { empty_pct: 10, cost_per_first_accepted_usd: 1, rework_pct: 4, lead_p90_hours: 8 } as const;
export type TargetKey = keyof typeof TARGETS;
export const SETTING_AUTOTUNE = 'autotune.enabled';
const COOLDOWN_MS = 6 * 3_600_000;
const LOOKBACK_MS = 7 * 24 * 3_600_000;
const MIN_PROPOSAL_SAMPLES = 10;
const PROPOSAL_HOURS = 24;

interface Move { knob: keyof DispatchTuning & string; dir: 1 | -1 }
/** Per metric, in order of preference: the knob moves that should lower it. */
const MOVES: Record<TargetKey, readonly Move[]> = {
  empty_pct: [{ knob: 'min_queue_to_wake', dir: 1 }, { knob: 'fires_per_hour', dir: -1 }, { knob: 'session_idle_minutes', dir: -1 }],
  cost_per_first_accepted_usd: [{ knob: 'batch_effort_minutes', dir: 1 }, { knob: 'session_max_batches', dir: 1 }],
  rework_pct: [{ knob: 'risk_threshold_pct', dir: -1 }, { knob: 'batch_effort_minutes', dir: -1 }],
  lead_p90_hours: [{ knob: 'priority_age_boost_minutes', dir: -1 }, { knob: 'fires_per_hour', dir: 1 }, { knob: 'min_queue_to_wake', dir: -1 }],
};

/** Pure: the metric furthest above its target (relative gap), or null when every measured one is on target. */
export function worstMetric(m: Metrics): { key: TargetKey; value: number; gap: number } | null {
  let worst: { key: TargetKey; value: number; gap: number } | null = null;
  for (const key of Object.keys(TARGETS) as TargetKey[]) {
    const value = key === 'empty_pct' ? m.empty_pct : key === 'rework_pct' ? m.rework_pct : key === 'lead_p90_hours' ? m.lead_p90_hours : m.cost_per_first_accepted_usd;
    if (value === null || value <= TARGETS[key]) continue;
    const gap = (value - TARGETS[key]) / TARGETS[key];
    if (!worst || gap > worst.gap) worst = { key, value, gap };
  }
  return worst;
}

/** Pure: the next value of a knob one step in `dir`, clamped inside its safe band; null when it already sits at the edge. */
export function stepWithin(current: number, dir: 1 | -1, step: number, safeMin: number, safeMax: number): number | null {
  if (current < safeMin || current > safeMax) return null; // set outside the band by hand: the cron does not touch it
  const next = Math.round((current + dir * step) * 1000) / 1000;
  const clamped = Math.min(safeMax, Math.max(safeMin, next));
  return clamped === current ? null : clamped;
}

export async function autotuneEnabled(env: Env): Promise<boolean> {
  return !['0', 'false', 'off', 'no'].includes((await getSetting(env, SETTING_AUTOTUNE)).trim().toLowerCase());
}

async function recentlyReverted(env: Env, knob: string, dir: 1 | -1, now: number): Promise<boolean> {
  const { results } = await env.DB.prepare("SELECT old_value, new_value FROM tuning_experiments WHERE knob = ? AND status = 'reverted' AND ended_at >= ?")
    .bind(knob, new Date(now - LOOKBACK_MS).toISOString()).all<{ old_value: string; new_value: string }>();
  return results.some((r) => { const o = Number(r.old_value); const n = Number(r.new_value); return Number.isFinite(o) && Number.isFinite(n) && Math.sign(n - o) === dir; });
}

export type ProposalResult = { started: Experiment } | { skipped: string };

/** Proposes and starts one experiment when conditions allow; says why when it does not. */
export async function proposeTuning(env: Env, now = Date.now()): Promise<ProposalResult> {
  if (!(await autotuneEnabled(env))) return { skipped: 'autotune tắt' };
  if ((await activeExperiments(env)).length > 0) return { skipped: 'đang có thử nghiệm chạy' };
  const last = await env.DB.prepare("SELECT MAX(ended_at) AS at FROM tuning_experiments WHERE status <> 'active'").first<{ at: string | null }>();
  if (last?.at && now - Date.parse(last.at) < COOLDOWN_MS) return { skipped: 'chưa hết thời gian nghỉ sau thử nghiệm trước' };
  const metrics = await windowMetrics(env, now - LOOKBACK_MS, now);
  if (metrics.samples < MIN_PROPOSAL_SAMPLES) return { skipped: `số đo mỏng (${metrics.samples}/${MIN_PROPOSAL_SAMPLES} lượt giao 7 ngày)` };
  const worst = worstMetric(metrics);
  if (!worst) return { skipped: 'mọi chỉ số đích đã đạt' };
  const tuning = await loadTuning(env);
  for (const move of MOVES[worst.key]) {
    const knob = knobOf(move.knob);
    if (!knob) continue;
    const current = (await knob.read(env)) ?? (DEFAULT_TUNING[move.knob] as number);
    const next = stepWithin(Number(tuning[move.knob] ?? current), move.dir, knob.step, knob.safeMin, knob.safeMax);
    if (next === null || await recentlyReverted(env, knob.name, move.dir, now)) continue;
    const reason = `${worst.key} ${worst.value} vượt đích ${TARGETS[worst.key]}`;
    await logTuning(env, now, 'proposed', knob.name, `${current} → ${next}: ${reason}`);
    return { started: await startExperiment(env, { knob: knob.name, value: next, source: 'cron', actor: 'system:autotune', reason, hours: PROPOSAL_HOURS }, now) };
  }
  return { skipped: `không còn núm an toàn để chỉnh cho ${worst.key}` };
}
