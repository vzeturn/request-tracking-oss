import { forbidden, invalid, type Env } from '../env';
import type { Ctx } from './context';
import { getSetting, setSetting } from './settings';
import { cancelExperiments, MAX_HOURS, MIN_HOURS, startExperiment } from './tuningExperiments';
import { TUNING_KNOB_NAMES } from './tuningKnobs';

/**
 * Dispatch tuning (owner 2026-11-24, RT-0898): the knobs of cloud dispatch live in the setting `dispatch_tuning`, so the
 * owner (or the iMac on the owner's word) changes them with set_dispatch_tuning, without a redeploy. A field left out
 * keeps its default below. Per-account caps (sessions, fires, until when) live in set_account_config.
 */
export interface PlanCap { sessions: number; fires: number }
export type PlanName = 'pro' | 'max' | 'ultra';
export interface DispatchTuning {
  /** Cloud sessions working one project at once (RT-0354). */
  sessions_per_project: number;
  /** Work in progress longer than this goes first and past the project cap (RT-0893). */
  aged_minutes: number;
  /** A lead session silent this long loses its whole batch: every request it holds is released (RT-0894). */
  batch_silent_minutes: number;
  /** A silent batch whose session reported unsaved changes is kept this long before release; never below batch_silent_minutes (RT-0882). */
  batch_dirty_hold_minutes: number;
  /** A session's schedule that only postpones its own work falls due after this many minutes (RT-0897). */
  self_deferral_due_minutes: number;
  /** false = sessions may park their own work for later again. */
  self_deferral_guard: boolean;
  /** Sessions at once and wakes per 5-minute round, per Claude plan, for an account with no cap of its own. */
  plan_capacity: Record<PlanName, PlanCap>;
  /** Wakes of one account in any 60 minutes; kept under the routine's own limit (~30/h, then 429) (RT-0904). */
  fires_per_hour: number;
  /** A cloud session's last call was save_handoff: the hub lets its claim go handoff_quiet_minutes later (RT-0904). */
  release_on_handoff: boolean;
  /** Minutes of silence after a save_handoff before its claim is let go. */
  handoff_quiet_minutes: number;
  /** Claims released this many times in a row with no progress put the request on hold; 0 = off (RT-0904). */
  no_progress_wakes: number;
  /** How long such a request is not woken for. */
  no_progress_backoff_minutes: number;
  /** An AI's owner wait on a decision within its authority is answered by the hub (recommended option) (RT-0937). */
  owner_wait_auto_answer: boolean;
  /** Failed review rounds before record_review parks a request on the owner; never fewer than the gate's rounds (RT-0937). */
  review_rounds_before_owner: number;
  /** Batches one cloud session takes before lead.sh ends it; more batches = fewer wakes per request (RT-0938). */
  session_max_batches: number;
  /** Minutes after which lead.sh hands a session nothing more (RT-0938). */
  session_max_minutes: number;
  /** Minutes a session that has worked a batch keeps asking for new work of its lane before it ends; 0 = end at once (RT-0938). */
  session_idle_minutes: number;
  /** Every this many minutes a request has waited since approval, its priority rises one step (urgent > high > normal > low), so old ordinary work overtakes new urgent work; 0 = off (RT-1047). */
  priority_age_boost_minutes: number;
  /** Estimated effort (minutes) one session's batch may add up to; a request with no estimate counts as batch_default_effort_minutes (RT-1047). */
  batch_effort_minutes: number;
  batch_default_effort_minutes: number;
  /** Projects whose upgrade work the iMac takes while it is online (RT-1056); [] = off. */
  imac_prefer_projects: string[];
  /** Projects only the iMac works, marked "bắt buộc iMac" (owner 2026-11-29, ADR 0169); [] = off. */
  imac_only_projects: string[];
  /** Request types counted as upgrade work there; origins ai_upgrade and ai_roadmap always count (RT-1056). */
  imac_prefer_types: string[];
  /** The iMac quiet this long (or signed off) gives that work back to the cloud; 0 = never (RT-1056). */
  imac_offline_release_minutes: number;
  /** Cloud claim releases without progress after which a request goes to the online iMac (RT-1062); 0 = off. */
  imac_loop_releases: number;
  /** A wake needs this many waiting requests in the account's lane, unless one is urgent/critical/blocker, an unblocker or aged (RT-1044). */
  min_queue_to_wake: number;
  /** A 5-hour window resetting within this many minutes, with quota left, scores higher: its quota is spent first (RT-1044). */
  reset_soon_minutes: number;
  /** A weekly window resetting within this many hours, with quota left, scores higher the same way (RT-1044). */
  week_reset_soon_hours: number;
  /** Percent of a window kept for incidents: the 'scored' policy gives non-urgent work no account projected past 100 - this (RT-1044). */
  reserve_pct: number;
  /** Wake decisions kept in the log read by the MCP tool wake_decisions (RT-1044). */
  decision_log_keep: number;
  /** A project whose 14-day quality risk score reaches this percent goes to the elevated level (RT-1046). */
  risk_threshold_pct: number;
  /** An elevated project returns to normal once its score is under this percent (RT-1046); never above the threshold. */
  risk_clear_pct: number;
  /** Deliveries the 14 days must hold before a score moves the level; fewer keeps the level as it is, except that a project with no delivery at all in the window returns to normal (RT-1046). */
  risk_min_deliveries: number;
  /** Requests in one batch of an elevated project, at most (RT-1046). */
  risk_batch_size: number;
  /** Batches one session takes when its batch is of an elevated project, at most (RT-1046). */
  risk_session_batches: number;
  /** ISO instant until which the development phase runs (RT-1065): cloud/hub AI create temporary keys themselves; '' = off. */
  dev_phase_until: string;
  /** With cloud dispatch off, a due scheduled request nobody holds this long past due raises a high alert (RT-1437). */
  late_due_alert_minutes: number;
  /** An approved incident nobody started this long after approval raises a high alert, whatever the cloud state (RT-1437). */
  late_incident_alert_minutes: number;
  /** A machine claim on work in motion with no write on the request this long is released once and alerted (RT-1437). */
  machine_idle_release_minutes: number;
  /** ISO instant until which the three late_* / machine_idle values above apply; past it their defaults do; '' = no end. */
  late_alert_until: string;
  /** RT-1512 (ADR 0160): the easy classes the hub settles itself: grant, alert_quiet, accept_rerun ([] = off). */
  hub_easy_classes: string[];
  /** An alert request is settled as quiet once none of its alerts came back for this many hours (RT-1512). */
  hub_easy_alert_quiet_hours: number;
  /** Alert sources whose silence means the condition cleared: signal_sweep (state probes), log_scan (Fly error lines). */
  hub_easy_alert_sources: string[];
  /** A fresh "Cấp cho trợ lý AI" request is kept from iMac/cloud this many minutes so the hub tries it first. */
  hub_easy_hold_minutes: number;
  /** An AI acceptance check that returned no answer is run again this many times, each this many minutes after the last. */
  hub_easy_accept_retries: number;
  hub_easy_rerun_minutes: number;
  /** ISO instant until which the hub_easy_* values above apply; past it their defaults do; '' = no end. */
  hub_easy_until: string;
  /**
   * RT-1523 (ADR 0163): projects whose simple docs requests the hub edits itself on the code runner, when hub_easy_classes
   * holds 'code' (it does not by default: the class is opt-in).
   */
  hub_code_projects: string[];
}

export const DEFAULT_TUNING: DispatchTuning = {
  sessions_per_project: 6,
  aged_minutes: 60,
  batch_silent_minutes: 60,
  batch_dirty_hold_minutes: 360,
  self_deferral_due_minutes: 2,
  self_deferral_guard: true,
  plan_capacity: { pro: { sessions: 2, fires: 1 }, max: { sessions: 6, fires: 6 }, ultra: { sessions: 12, fires: 12 } },
  fires_per_hour: 25,
  release_on_handoff: true,
  handoff_quiet_minutes: 3,
  no_progress_wakes: 3,
  no_progress_backoff_minutes: 60,
  owner_wait_auto_answer: true,
  review_rounds_before_owner: 3,
  session_max_batches: 4,
  session_max_minutes: 120,
  session_idle_minutes: 15,
  priority_age_boost_minutes: 240,
  batch_effort_minutes: 90,
  batch_default_effort_minutes: 30,
  imac_prefer_projects: ['request-tracking'],
  imac_only_projects: ['request-tracking'],
  imac_prefer_types: ['feature', 'change', 'ui', 'integration'],
  imac_offline_release_minutes: 30,
  imac_loop_releases: 2,
  min_queue_to_wake: 2,
  reset_soon_minutes: 45,
  week_reset_soon_hours: 6,
  reserve_pct: 10,
  decision_log_keep: 200,
  risk_threshold_pct: 15,
  risk_clear_pct: 5,
  risk_min_deliveries: 3,
  risk_batch_size: 1,
  risk_session_batches: 2,
  dev_phase_until: '',
  late_due_alert_minutes: 60,
  late_incident_alert_minutes: 30,
  machine_idle_release_minutes: 60,
  late_alert_until: '',
  hub_easy_classes: ['grant', 'alert_quiet', 'accept_rerun'],
  hub_easy_alert_quiet_hours: 24,
  hub_easy_alert_sources: ['signal_sweep'],
  hub_easy_hold_minutes: 15,
  hub_easy_accept_retries: 2,
  hub_easy_rerun_minutes: 30,
  hub_easy_until: '',
  hub_code_projects: ['request-tracking'],
};

export const TUNING_KEY = 'dispatch_tuning';
/** The env field withAccountConfig lays the stored tuning on, so synchronous code (fireTargets) reads it too. */
export const TUNING_ENV = 'DISPATCH_TUNING';

/** The tuning in `raw` (stored JSON) over the defaults; a broken or out-of-range field keeps its default. */
export function parseTuning(raw: string | undefined): DispatchTuning {
  let stored: Partial<DispatchTuning> = {};
  try { stored = raw ? JSON.parse(raw) as Partial<DispatchTuning> : {}; } catch { stored = {}; }
  const num = (v: unknown, d: number, min: number, max: number): number =>
    (typeof v === 'number' && Number.isFinite(v) && v >= min && v <= max ? Math.floor(v) : d);
  const words = (v: unknown, d: string[]): string[] =>
    (Array.isArray(v) && v.length <= 50 && v.every((x) => typeof x === 'string' && /^[a-z0-9_-]{1,60}$/.test(x)) ? [...v] as string[] : d);
  const instant = (v: unknown, d: string): string =>
    (typeof v === 'string' && (v === '' || (v.length <= 40 && Number.isFinite(Date.parse(v)))) ? v : d);
  const plans = { ...DEFAULT_TUNING.plan_capacity };
  for (const plan of Object.keys(plans) as PlanName[]) {
    const p = (stored.plan_capacity ?? {})[plan] as Partial<PlanCap> | undefined;
    if (p) plans[plan] = { sessions: num(p.sessions, plans[plan].sessions, 0, 50), fires: num(p.fires, plans[plan].fires, 0, 50) };
  }
  return {
    sessions_per_project: num(stored.sessions_per_project, DEFAULT_TUNING.sessions_per_project, 1, 50),
    aged_minutes: num(stored.aged_minutes, DEFAULT_TUNING.aged_minutes, 5, 7 * 24 * 60),
    batch_silent_minutes: num(stored.batch_silent_minutes, DEFAULT_TUNING.batch_silent_minutes, 10, 24 * 60),
    batch_dirty_hold_minutes: num(stored.batch_dirty_hold_minutes, DEFAULT_TUNING.batch_dirty_hold_minutes, 10, 3 * 24 * 60),
    self_deferral_due_minutes: num(stored.self_deferral_due_minutes, DEFAULT_TUNING.self_deferral_due_minutes, 1, 24 * 60),
    self_deferral_guard: typeof stored.self_deferral_guard === 'boolean' ? stored.self_deferral_guard : DEFAULT_TUNING.self_deferral_guard,
    plan_capacity: plans,
    fires_per_hour: num(stored.fires_per_hour, DEFAULT_TUNING.fires_per_hour, 1, 200),
    release_on_handoff: typeof stored.release_on_handoff === 'boolean' ? stored.release_on_handoff : DEFAULT_TUNING.release_on_handoff,
    handoff_quiet_minutes: num(stored.handoff_quiet_minutes, DEFAULT_TUNING.handoff_quiet_minutes, 1, 60),
    no_progress_wakes: num(stored.no_progress_wakes, DEFAULT_TUNING.no_progress_wakes, 0, 50),
    no_progress_backoff_minutes: num(stored.no_progress_backoff_minutes, DEFAULT_TUNING.no_progress_backoff_minutes, 5, 24 * 60),
    owner_wait_auto_answer: typeof stored.owner_wait_auto_answer === 'boolean' ? stored.owner_wait_auto_answer : DEFAULT_TUNING.owner_wait_auto_answer,
    review_rounds_before_owner: num(stored.review_rounds_before_owner, DEFAULT_TUNING.review_rounds_before_owner, 1, 10),
    session_max_batches: num(stored.session_max_batches, DEFAULT_TUNING.session_max_batches, 1, 20),
    session_max_minutes: num(stored.session_max_minutes, DEFAULT_TUNING.session_max_minutes, 15, 240),
    session_idle_minutes: num(stored.session_idle_minutes, DEFAULT_TUNING.session_idle_minutes, 0, 60),
    priority_age_boost_minutes: num(stored.priority_age_boost_minutes, DEFAULT_TUNING.priority_age_boost_minutes, 0, 30 * 24 * 60),
    batch_effort_minutes: num(stored.batch_effort_minutes, DEFAULT_TUNING.batch_effort_minutes, 10, 24 * 60),
    batch_default_effort_minutes: num(stored.batch_default_effort_minutes, DEFAULT_TUNING.batch_default_effort_minutes, 1, 24 * 60),
    imac_prefer_projects: words(stored.imac_prefer_projects, DEFAULT_TUNING.imac_prefer_projects),
    imac_only_projects: words(stored.imac_only_projects, DEFAULT_TUNING.imac_only_projects),
    imac_prefer_types: words(stored.imac_prefer_types, DEFAULT_TUNING.imac_prefer_types),
    imac_offline_release_minutes: num(stored.imac_offline_release_minutes, DEFAULT_TUNING.imac_offline_release_minutes, 0, 7 * 24 * 60),
    imac_loop_releases: num(stored.imac_loop_releases, DEFAULT_TUNING.imac_loop_releases, 0, 20),
    min_queue_to_wake: num(stored.min_queue_to_wake, DEFAULT_TUNING.min_queue_to_wake, 1, 20),
    reset_soon_minutes: num(stored.reset_soon_minutes, DEFAULT_TUNING.reset_soon_minutes, 5, 300),
    week_reset_soon_hours: num(stored.week_reset_soon_hours, DEFAULT_TUNING.week_reset_soon_hours, 1, 48),
    reserve_pct: num(stored.reserve_pct, DEFAULT_TUNING.reserve_pct, 0, 50),
    decision_log_keep: num(stored.decision_log_keep, DEFAULT_TUNING.decision_log_keep, 10, 500),
    risk_threshold_pct: num(stored.risk_threshold_pct, DEFAULT_TUNING.risk_threshold_pct, 1, 100),
    risk_clear_pct: Math.min(
      num(stored.risk_clear_pct, DEFAULT_TUNING.risk_clear_pct, 1, 99),
      num(stored.risk_threshold_pct, DEFAULT_TUNING.risk_threshold_pct, 1, 100),
    ),
    risk_min_deliveries: num(stored.risk_min_deliveries, DEFAULT_TUNING.risk_min_deliveries, 1, 50),
    risk_batch_size: num(stored.risk_batch_size, DEFAULT_TUNING.risk_batch_size, 1, 5),
    risk_session_batches: num(stored.risk_session_batches, DEFAULT_TUNING.risk_session_batches, 1, 20),
    dev_phase_until: instant(stored.dev_phase_until, DEFAULT_TUNING.dev_phase_until),
    late_due_alert_minutes: num(stored.late_due_alert_minutes, DEFAULT_TUNING.late_due_alert_minutes, 10, 24 * 60),
    late_incident_alert_minutes: num(stored.late_incident_alert_minutes, DEFAULT_TUNING.late_incident_alert_minutes, 5, 24 * 60),
    machine_idle_release_minutes: num(stored.machine_idle_release_minutes, DEFAULT_TUNING.machine_idle_release_minutes, 20, 24 * 60),
    late_alert_until: instant(stored.late_alert_until, DEFAULT_TUNING.late_alert_until),
    hub_easy_classes: words(stored.hub_easy_classes, DEFAULT_TUNING.hub_easy_classes),
    hub_easy_alert_quiet_hours: num(stored.hub_easy_alert_quiet_hours, DEFAULT_TUNING.hub_easy_alert_quiet_hours, 12, 720),
    hub_easy_alert_sources: words(stored.hub_easy_alert_sources, DEFAULT_TUNING.hub_easy_alert_sources),
    hub_easy_hold_minutes: num(stored.hub_easy_hold_minutes, DEFAULT_TUNING.hub_easy_hold_minutes, 0, 120),
    hub_easy_accept_retries: num(stored.hub_easy_accept_retries, DEFAULT_TUNING.hub_easy_accept_retries, 0, 10),
    hub_easy_rerun_minutes: num(stored.hub_easy_rerun_minutes, DEFAULT_TUNING.hub_easy_rerun_minutes, 10, 24 * 60),
    hub_easy_until: instant(stored.hub_easy_until, DEFAULT_TUNING.hub_easy_until),
    hub_code_projects: words(stored.hub_code_projects, DEFAULT_TUNING.hub_code_projects),
  };
}

/** Tuning from an env already overlaid by withAccountConfig (synchronous callers). */
export const tuningOf = (env: Env): DispatchTuning => parseTuning((env as unknown as Record<string, string | undefined>)[TUNING_ENV]);

/** Tuning read from the settings (the overlay when present, else the stored value). */
export async function loadTuning(env: Env): Promise<DispatchTuning> {
  const overlaid = (env as unknown as Record<string, string | undefined>)[TUNING_ENV];
  return parseTuning(overlaid ?? await getSetting(env, TUNING_KEY));
}

/**
 * Reads (no fields) or changes the tuning; a field given replaces, `null` resets it to its default. A change of a tunable
 * knob (RT-1049, ADR 0136) runs as an experiment with bounds and an expiry (`experiment_hours`, default 24): the cron puts
 * the old value back when the target metrics get worse. Other fields apply at once as before.
 */
export async function setDispatchTuning(ctx: Ctx, input: Record<string, unknown>, now = Date.now()): Promise<Record<string, unknown>> {
  if (ctx.actor.kind !== 'owner' && ctx.actor.id !== 'agent:imac') throw forbidden('Chỉ chủ dự án (hoặc AI iMac theo lời chủ dự án) đổi cấu hình điều phối.');
  let stored: Record<string, unknown> = {};
  try { stored = JSON.parse((await getSetting(ctx.env, TUNING_KEY)) || '{}') as Record<string, unknown>; } catch { stored = {}; }
  const fields = Object.keys(DEFAULT_TUNING);
  const { experiment_hours: hoursInput, ...rest } = input;
  const changes = Object.entries(rest).filter(([k]) => fields.includes(k));
  const unknown = Object.keys(rest).filter((k) => !fields.includes(k));
  if (unknown.length > 0) throw invalid(`Trường không có: ${unknown.join(', ')}. Có: ${fields.join(', ')}.`);
  if (changes.length === 0) return { stored, effective: parseTuning(JSON.stringify(stored)), defaults: DEFAULT_TUNING };
  if (hoursInput !== undefined && (typeof hoursInput !== 'number' || !Number.isInteger(hoursInput) || hoursInput < MIN_HOURS || hoursInput > MAX_HOURS)) {
    throw invalid(`experiment_hours: số nguyên ${MIN_HOURS}–${MAX_HOURS}.`);
  }
  const trials: Array<[string, number]> = [];
  const reset: string[] = [];
  const next = { ...stored };
  for (const [k, v] of changes) {
    if (v === null) { delete next[k]; if (TUNING_KNOB_NAMES.has(k)) reset.push(k); }
    else if (k === 'plan_capacity') next[k] = { ...(next[k] as object ?? {}), ...(v as object) };
    else if (TUNING_KNOB_NAMES.has(k) && typeof v === 'number') { if (stored[k] !== v) trials.push([k, v]); }
    else next[k] = v;
  }
  const effective = parseTuning(JSON.stringify({ ...next, ...Object.fromEntries(trials) }));
  for (const [k, v] of changes) {
    if (v !== null && k !== 'plan_capacity' && JSON.stringify(effective[k as keyof DispatchTuning]) !== JSON.stringify(v)) {
      throw invalid(`${k}: giá trị ngoài khoảng cho phép (${JSON.stringify(v)}).`);
    }
  }
  const at = new Date(now).toISOString();
  await setSetting(ctx.env, TUNING_KEY, JSON.stringify(next), at);
  for (const k of reset) await cancelExperiments(ctx.env, k, now);
  const experiments = [];
  for (const [knob, value] of trials) {
    experiments.push(await startExperiment(ctx.env, {
      knob, value, source: ctx.actor.kind === 'owner' ? 'owner' : 'ai', actor: ctx.actor.id, hours: hoursInput as number | undefined, reason: 'set_dispatch_tuning',
    }, now));
  }
  const after = JSON.parse((await getSetting(ctx.env, TUNING_KEY)) || '{}') as Record<string, unknown>;
  console.warn(JSON.stringify({ event: 'dispatch_tuning_set', by: ctx.actor.id, tuning: after }));
  return { stored: after, effective: parseTuning(JSON.stringify(after)), experiments: experiments.map((e) => ({ id: e.id, knob: e.knob, old: e.old_value, new: e.new_value, lower: e.lower_bound, upper: e.upper_bound, expires_at: e.expires_at })) };
}
