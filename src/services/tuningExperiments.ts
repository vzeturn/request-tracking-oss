import { invalid, type Env } from '../env';
import { knobOf, checkValue, type Knob } from './tuningKnobs';
import { judge, windowMetrics, type Judgement, type Metrics } from './tuningMetrics';

/**
 * Closed-loop tuning (RT-1049, ADR 0136). A change of a dispatch knob is an experiment: it has the old value, hard bounds, an
 * expiry and the baseline metrics of the period before it. `evaluateExperiments` (cron) puts the old value back when the metrics
 * since the start got worse than the baseline by more than the guard, and settles every experiment at its expiry.
 */
export type ExperimentSource = 'owner' | 'cron' | 'ai';
export type ExperimentStatus = 'active' | 'kept' | 'reverted' | 'superseded' | 'cancelled';

export interface Experiment {
  id: number; knob: string; old_value: number | null; new_value: number | null; lower_bound: number; upper_bound: number;
  source: ExperimentSource; actor: string; reason: string; started_at: string; expires_at: string; ended_at: string;
  status: ExperimentStatus; baseline: Metrics | null; result: Record<string, unknown>;
}
interface Row extends Omit<Experiment, 'old_value' | 'new_value' | 'baseline' | 'result'> { old_value: string; new_value: string; baseline: string; result: string }

export const DEFAULT_HOURS = 24;
export const MIN_HOURS = 1;
export const MAX_HOURS = 168;
const HOUR_MS = 3_600_000;
/** The baseline looks back as long as the experiment may run, never less than a day. */
const MIN_BASELINE_MS = 24 * HOUR_MS;

const parseJson = <T>(raw: string, fallback: T): T => {
  try { return JSON.parse(raw) as T; } catch (error) {
    console.error(JSON.stringify({ event: 'tuning_json_unreadable', error: error instanceof Error ? error.name : 'Error' }));
    return fallback;
  }
};
const num = (raw: string): number | null => { const v = parseJson<unknown>(raw, null); return typeof v === 'number' ? v : null; };
const hydrate = (r: Row): Experiment => ({
  ...r, old_value: num(r.old_value), new_value: num(r.new_value),
  baseline: parseJson<Metrics | null>(r.baseline, null), result: parseJson<Record<string, unknown>>(r.result, {}),
});

export async function logTuning(env: Env, now: number, kind: string, knob: string, detail: string, experimentId = 0): Promise<void> {
  await env.DB.prepare('INSERT INTO tuning_log (at, experiment_id, knob, kind, detail) VALUES (?, ?, ?, ?, ?)')
    .bind(new Date(now).toISOString(), experimentId, knob, kind, detail.slice(0, 1000)).run();
  console.warn(JSON.stringify({ event: `tuning_${kind}`, knob, experiment: experimentId, detail: detail.slice(0, 300) }));
}

export async function activeExperiments(env: Env, knob?: string): Promise<Experiment[]> {
  const { results } = await env.DB.prepare("SELECT * FROM tuning_experiments WHERE status = 'active' AND (?1 = '' OR knob = ?1) ORDER BY id")
    .bind(knob ?? '').all<Row>();
  return results.map(hydrate);
}

async function close(env: Env, id: number, status: ExperimentStatus, now: number, result: Record<string, unknown>): Promise<void> {
  await env.DB.prepare("UPDATE tuning_experiments SET status = ?, ended_at = ?, result = ? WHERE id = ? AND status = 'active'")
    .bind(status, new Date(now).toISOString(), JSON.stringify(result), id).run();
}

export interface StartInput {
  knob: string; value: number; source: ExperimentSource; actor: string; reason?: string; hours?: number;
  /** The change is already written (account config); only the record is made. */
  alreadyApplied?: boolean; oldValue?: number | null; expiresAt?: string;
}

/**
 * Applies `value` to the knob as an experiment. The bounds are the hard range for the owner/AI and the safe band for the cron;
 * a value outside them is refused. A running experiment of the same knob is superseded and keeps its old value as the
 * one to go back to, so a revert always lands on a value that was settled before any trial.
 */
export async function startExperiment(env: Env, input: StartInput, now = Date.now()): Promise<Experiment> {
  const knob = knobOf(input.knob);
  if (!knob) throw invalid(`${input.knob}: không phải núm có thể thử nghiệm.`);
  checkValue(knob, input.value);
  const lower = input.source === 'cron' ? knob.safeMin : knob.min;
  const upper = input.source === 'cron' ? knob.safeMax : knob.max;
  if (input.value < lower || input.value > upper) throw invalid(`${knob.name}: ${input.value} ngoài biên ${lower}–${upper} của thử nghiệm.`);
  const hours = Math.floor(Number(input.hours ?? DEFAULT_HOURS));
  if (!Number.isFinite(hours) || hours < MIN_HOURS || hours > MAX_HOURS) throw invalid(`hạn thử nghiệm: ${MIN_HOURS}–${MAX_HOURS} giờ.`);
  const expires = input.expiresAt ? new Date(Math.min(Date.parse(input.expiresAt), now + MAX_HOURS * HOUR_MS)).toISOString() : new Date(now + hours * HOUR_MS).toISOString();
  if (!(Date.parse(expires) > now)) throw invalid('hạn thử nghiệm phải ở tương lai.');
  const prior = (await activeExperiments(env, knob.name))[0];
  const current = await knob.read(env);
  const oldValue = prior ? prior.old_value : input.alreadyApplied ? (input.oldValue ?? null) : current;
  const at = new Date(now).toISOString();
  if (!input.alreadyApplied) await knob.write(env, input.value, at);
  if (prior) await close(env, prior.id, 'superseded', now, { by: input.source });
  const baselineSpan = Math.max(MIN_BASELINE_MS, Date.parse(expires) - now);
  const baseline = await windowMetrics(env, now - baselineSpan, now);
  const res = await env.DB.prepare(
    `INSERT INTO tuning_experiments (knob, old_value, new_value, lower_bound, upper_bound, source, actor, reason, started_at, expires_at, baseline)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).bind(knob.name, JSON.stringify(oldValue), JSON.stringify(input.value), lower, upper, input.source, input.actor, (input.reason ?? '').slice(0, 500), at, expires, JSON.stringify(baseline)).run();
  const id = Number(res.meta.last_row_id);
  await logTuning(env, now, 'started', knob.name, `${oldValue ?? 'mặc định'} → ${input.value} (${input.source}, hạn ${expires}, biên ${lower}–${upper})${input.reason ? `: ${input.reason}` : ''}`, id);
  const row = await env.DB.prepare('SELECT * FROM tuning_experiments WHERE id = ?').bind(id).first<Row>();
  if (!row) throw new Error('tuning experiment row missing after insert');
  return hydrate(row);
}

/** A plain reset of a knob (null): its running experiment is cancelled, the knob keeps whatever the caller set. */
export async function cancelExperiments(env: Env, knobName: string, now = Date.now()): Promise<number> {
  const running = await activeExperiments(env, knobName);
  for (const e of running) {
    await close(env, e.id, 'cancelled', now, { reason: 'knob reset by hand' });
    await logTuning(env, now, 'cancelled', knobName, 'đặt lại về mặc định bằng tay', e.id);
  }
  return running.length;
}

async function revert(env: Env, e: Experiment, knob: Knob, now: number, why: string, judgement: Judgement | null, trial: Metrics): Promise<void> {
  const current = await knob.read(env);
  if (current !== e.new_value) {
    await close(env, e.id, 'superseded', now, { why: 'value changed by hand during the trial', current, trial });
    await logTuning(env, now, 'superseded', e.knob, `giá trị đã bị đổi tay (${current ?? 'mặc định'}), không lùi`, e.id);
    return;
  }
  await knob.write(env, e.old_value, new Date(now).toISOString());
  await close(env, e.id, 'reverted', now, { why, reasons: judgement?.reasons ?? [], trial });
  await logTuning(env, now, 'reverted', e.knob, `lùi ${e.new_value} → ${e.old_value ?? 'mặc định'}: ${why}${judgement?.reasons.length ? ` (${judgement.reasons.join('; ')})` : ''}`, e.id);
}

export interface EvaluationReport { checked: number; reverted: number; kept: number; superseded: number }

/** Cron: judges every running experiment; bad metrics revert at once, expiry settles the rest. Never throws for one bad row. */
export async function evaluateExperiments(env: Env, now = Date.now()): Promise<EvaluationReport> {
  const report: EvaluationReport = { checked: 0, reverted: 0, kept: 0, superseded: 0 };
  for (const e of await activeExperiments(env)) {
    report.checked += 1;
    try {
      const knob = knobOf(e.knob);
      if (!knob) { await close(env, e.id, 'cancelled', now, { why: 'unknown knob' }); continue; }
      const current = await knob.read(env);
      if (current !== e.new_value) {
        await close(env, e.id, 'superseded', now, { why: 'value changed by hand during the trial', current });
        await logTuning(env, now, 'superseded', e.knob, `giá trị đã bị đổi tay (${current ?? 'mặc định'})`, e.id);
        report.superseded += 1;
        continue;
      }
      const trial = await windowMetrics(env, Date.parse(e.started_at), now);
      const judgement = e.baseline ? judge(e.baseline, trial) : { verdict: 'insufficient' as const, reasons: ['không có baseline'] };
      if (judgement.verdict === 'worse') { await revert(env, e, knob, now, 'chỉ số xấu hơn giai đoạn trước', judgement, trial); report.reverted += 1; continue; }
      if (now < Date.parse(e.expires_at)) continue;
      // Expired. A cron trial with no evidence goes back; an owner's change stays when nothing measured against it.
      if (judgement.verdict === 'insufficient' && e.source === 'cron') {
        await revert(env, e, knob, now, 'hết hạn mà chưa đủ số đo', judgement, trial);
        report.reverted += 1;
        continue;
      }
      await close(env, e.id, 'kept', now, { verdict: judgement.verdict, reasons: judgement.reasons, trial });
      await logTuning(env, now, 'kept', e.knob, `giữ ${e.new_value} (${judgement.verdict}; ${trial.samples} lượt giao)`, e.id);
      report.kept += 1;
    } catch (error) {
      console.error(JSON.stringify({ event: 'tuning_evaluate_failed', experiment: e.id, knob: e.knob, error: error instanceof Error ? error.message : String(error) }));
    }
  }
  return report;
}

export async function recentExperiments(env: Env, limit = 20): Promise<Experiment[]> {
  const { results } = await env.DB.prepare('SELECT * FROM tuning_experiments ORDER BY id DESC LIMIT ?').bind(Math.min(100, Math.max(1, limit))).all<Row>();
  return results.map(hydrate);
}

export async function tuningLog(env: Env, limit = 50): Promise<Array<{ id: number; at: string; experiment_id: number; knob: string; kind: string; detail: string }>> {
  const { results } = await env.DB.prepare('SELECT id, at, experiment_id, knob, kind, detail FROM tuning_log ORDER BY id DESC LIMIT ?')
    .bind(Math.min(200, Math.max(1, limit))).all<{ id: number; at: string; experiment_id: number; knob: string; kind: string; detail: string }>();
  return results;
}
