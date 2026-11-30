import { AppError, forbidden, invalid, notFound, type Env } from '../env';
import { parseRequestCode, requestCode } from '../shared';
import type { Ctx } from './context';
import { getSetting } from './settings';
import {
  activeProbes, checkEveryMinutes, readSentry, runProbes, sentryBaseline,
  type Fetch, type ProbeResult, type ProbeRow, type SentryIssue, type SentryReading,
} from './postReleaseSignals';
import { buildRollbackPlan, fileIncident, POST_RELEASE_ACTOR, type IncidentEvidence, type RollbackPlan, type WatchFacts } from './postReleaseIncident';

/**
 * Post-release safety net (RT-1050 F, ADR 0138). Each delivered deploy gets a `post_release_watch`; while it is open the
 * hub fetches the project's synthetic probes and asks Sentry for new issues and the error rate since the release. The
 * canary decision is pure; a regression files one incident request and a rollback plan (never executed by the Worker).
 * A watch always ends: healthy, regressed (then rolled_back once confirmed), or expired.
 */

export type WatchState = 'watching' | 'healthy' | 'regressed' | 'rolled_back' | 'expired';
export const DEFAULT_WINDOW_MINUTES = 60;
/** After expires_at the watch still gets its final check; past this grace it is closed as expired without one. */
export const EXPIRY_GRACE_MINUTES = 60;
const MAX_DEPLOY_AGE_MS = 24 * 3_600_000;
const MAX_INCIDENT_ATTEMPTS = 5;
const MIN_ELAPSED_MINUTES = 5;
const ACTIVE_BATCH = 50;
const THRESHOLDS_KEY = 'post_release_thresholds';

// ---------- canary decision (pure) ----------

export interface Thresholds {
  /** Consecutive checks with a failed probe before it counts as a regression (a single blip never does). */
  probe_streak_min: number;
  /** A new Sentry issue counts only with at least this many events. */
  new_issue_min_events: number;
  /** Regressed when MORE than this many qualifying new issues exist. */
  new_issue_limit: number;
  /** Regressed when the error rate is strictly above baseline * factor ... */
  error_factor: number;
  /** ... and at least this many events happened since the release (noise floor). */
  error_min_events: number;
}
export const DEFAULT_THRESHOLDS: Thresholds = { probe_streak_min: 2, new_issue_min_events: 3, new_issue_limit: 0, error_factor: 2, error_min_events: 10 };

/** Reads the thresholds setting (JSON); every key that is missing or not a sane number keeps its default. */
export function parseThresholds(raw: string): Thresholds {
  let parsed: unknown;
  try {
    parsed = raw.trim() === '' ? {} : JSON.parse(raw);
  } catch (error) {
    console.warn(JSON.stringify({ event: 'post_release_thresholds_unreadable', error: error instanceof Error ? error.name : 'Error' }));
    return { ...DEFAULT_THRESHOLDS };
  }
  const source = (parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}) as Record<string, unknown>;
  const out = { ...DEFAULT_THRESHOLDS };
  for (const key of Object.keys(DEFAULT_THRESHOLDS) as Array<keyof Thresholds>) {
    const value = source[key];
    const okMin = key === 'probe_streak_min' ? 1 : key === 'error_factor' ? 1 : 0;
    if (typeof value === 'number' && Number.isFinite(value) && value >= okMin && value <= 100_000) out[key] = value;
  }
  return out;
}

export interface Signals {
  probes: ProbeResult[];
  /** Consecutive checks with a failed probe, this one included. */
  probe_fail_streak: number;
  /** null: Sentry unconfigured or unreachable, so it says nothing. */
  sentry: { issues: SentryIssue[]; events: number } | null;
  elapsed_minutes: number;
  /** Sentry events per hour before the release. */
  baseline_per_hour: number;
}
export interface Decision {
  verdict: 'healthy' | 'regressed';
  reasons: string[];
  probe_failures: ProbeResult[];
  new_issues: SentryIssue[];
  /** Set only when the error rate itself tripped the verdict. */
  error_rate: { events: number; per_hour: number; baseline_per_hour: number; limit_per_hour: number } | null;
}

/** The canary verdict of one check. `healthy` means "no regression now"; the watch ends healthy only when its window ends. */
export function decideCanary(signals: Signals, t: Thresholds): Decision {
  const reasons: string[] = [];
  const probe_failures = signals.probes.filter((p) => !p.ok);
  if (probe_failures.length > 0 && signals.probe_fail_streak >= t.probe_streak_min) {
    reasons.push(`${probe_failures.length} probe thất bại ${signals.probe_fail_streak} lần kiểm liên tiếp (ngưỡng ${t.probe_streak_min})`);
  }
  let new_issues: SentryIssue[] = [];
  let error_rate: Decision['error_rate'] = null;
  if (signals.sentry) {
    const qualifying = signals.sentry.issues.filter((i) => i.events >= t.new_issue_min_events);
    if (qualifying.length > t.new_issue_limit) {
      new_issues = qualifying;
      reasons.push(`${qualifying.length} lỗi Sentry mới (từ ${t.new_issue_min_events} sự kiện) kể từ bản phát hành, vượt giới hạn ${t.new_issue_limit}`);
    }
    const hours = Math.max(signals.elapsed_minutes, MIN_ELAPSED_MINUTES) / 60;
    const perHour = signals.sentry.events / hours;
    const limit = signals.baseline_per_hour * t.error_factor;
    if (signals.sentry.events >= t.error_min_events && perHour > limit) {
      error_rate = { events: signals.sentry.events, per_hour: perHour, baseline_per_hour: signals.baseline_per_hour, limit_per_hour: limit };
      reasons.push(`Tỉ lệ lỗi ${perHour.toFixed(1)}/giờ vượt ${t.error_factor}x mức nền (${limit.toFixed(1)}/giờ) với ${signals.sentry.events} sự kiện`);
    }
  }
  return { verdict: reasons.length > 0 ? 'regressed' : 'healthy', reasons, probe_failures, new_issues, error_rate };
}

/** A watch is checked when never checked, when its interval passed, or when its window ended (the final check). */
export function isDue(lastCheckedMs: number | null, nowMs: number, everyMinutes: number, expiresMs: number): boolean {
  if (nowMs >= expiresMs) return true;
  return lastCheckedMs === null || nowMs - lastCheckedMs >= everyMinutes * 60_000;
}

/** A watch past its window plus grace is closed without a check, whatever stopped the checks. */
export const isOverdue = (nowMs: number, expiresMs: number): boolean => nowMs >= expiresMs + EXPIRY_GRACE_MINUTES * 60_000;

// ---------- rows ----------

interface WatchRow extends WatchFacts {
  state: WatchState; window_minutes: number; baseline_error_rate: number; started_at: string; expires_at: string;
  last_checked_at: string; checks: number; signals_seen: number; probe_fail_streak: number; reason: string;
  last_evidence: string; rollback_plan: string; incident_request_id: number | null; incident_attempts: number; decided_at: string;
}
const COLUMNS = 'id, request_id, project_id, deploy_ref, deploy_bundle_id, state, window_minutes, baseline_error_rate, release_at, started_at, expires_at, ' +
  'last_checked_at, checks, signals_seen, probe_fail_streak, reason, last_evidence, rollback_plan, incident_request_id, incident_attempts, decided_at';

export interface WatchView {
  id: number; request: string; project_id: string; state: WatchState; deploy_ref: string; window_minutes: number;
  baseline_error_rate: number; started_at: string; expires_at: string; last_checked_at: string; checks: number; reason: string;
  incident_request: string | null; rollback_plan: RollbackPlan | null; evidence: unknown;
}

function parseJson<T>(raw: string, label: string, id: number): T | null {
  if (raw === '') return null;
  try {
    return JSON.parse(raw) as T;
  } catch (error) {
    console.error(JSON.stringify({ event: 'post_release_json_unreadable', watch: id, field: label, error: error instanceof Error ? error.name : 'Error' }));
    return null;
  }
}

export function toView(row: WatchRow): WatchView {
  return {
    id: row.id, request: requestCode(row.request_id), project_id: row.project_id, state: row.state, deploy_ref: row.deploy_ref,
    window_minutes: row.window_minutes, baseline_error_rate: row.baseline_error_rate, started_at: row.started_at, expires_at: row.expires_at,
    last_checked_at: row.last_checked_at, checks: row.checks, reason: row.reason,
    incident_request: row.incident_request_id === null ? null : requestCode(row.incident_request_id),
    rollback_plan: parseJson<RollbackPlan>(row.rollback_plan, 'rollback_plan', row.id), evidence: parseJson<unknown>(row.last_evidence, 'last_evidence', row.id),
  };
}

const staffOnly = (ctx: Ctx): void => {
  if (ctx.actor.kind !== 'owner' && ctx.actor.kind !== 'agent') throw forbidden();
};
const sysCtx = (env: Env): Ctx => ({ env, actor: POST_RELEASE_ACTOR, defer: () => undefined });
const iso = (ms: number): string => new Date(ms).toISOString();

async function loadWatch(env: Env, id: number): Promise<WatchRow | null> {
  return env.DB.prepare(`SELECT ${COLUMNS} FROM post_release_watch WHERE id = ?`).bind(id).first<WatchRow>();
}

/** Runs a guarded UPDATE and tells whether exactly one row changed (false: another tick already moved the watch). */
async function changedOne(stmt: D1PreparedStatement, what: string): Promise<boolean> {
  const changes = (await stmt.run()).meta.changes ?? 0;
  if (changes > 1) throw new Error(`${what} changed ${changes} rows, expected at most 1.`);
  return changes === 1;
}

// ---------- start ----------

interface DeployFacts { bundle_id: string; commit: string; at: string }

async function deployOf(env: Env, requestId: number, projectId: string, explicitRef: string, nowMs: number): Promise<DeployFacts> {
  const bundle = await env.DB.prepare(
    `SELECT b.id, b.commit_sha, b.created_at FROM evidence_links l JOIN evidence_bundles b ON b.id = l.bundle_id
      WHERE l.request_id = ? AND b.kind = 'deploy' AND b.project_id = ? AND (? = '' OR b.commit_sha = ?) ORDER BY b.created_at DESC LIMIT 1`,
  ).bind(requestId, projectId, explicitRef, explicitRef).first<{ id: string; commit_sha: string; created_at: string }>();
  if (bundle) {
    if (nowMs - Date.parse(bundle.created_at) > MAX_DEPLOY_AGE_MS) throw invalid('The deploy of this request is older than 24 hours: nothing left to watch.');
    return { bundle_id: bundle.id, commit: bundle.commit_sha, at: bundle.created_at };
  }
  if (/^[0-9a-f]{7,40}$/i.test(explicitRef)) return { bundle_id: '', commit: explicitRef.toLowerCase(), at: iso(nowMs) };
  throw invalid('No signed deploy evidence is linked to this request; pass deploy_ref (the commit that was deployed) to watch it anyway.');
}

export interface StartInput { requestId: number; windowMinutes?: number; deployRef?: string; fetcher?: Fetch; nowMs?: number }

/** Opens the watch of a delivered request's deploy. Idempotent: the same deploy returns its existing watch. */
export async function startWatch(env: Env, input: StartInput): Promise<{ watch: WatchView; created: boolean }> {
  const nowMs = input.nowMs ?? Date.now();
  const request = await env.DB.prepare('SELECT id, project_id, status FROM requests WHERE id = ?').bind(input.requestId).first<{ id: number; project_id: string; status: string }>();
  if (!request) throw notFound();
  if (request.status !== 'delivered' && request.status !== 'accepted') throw invalid(`${requestCode(request.id)} is ${request.status}: only a delivered or accepted request has a deploy to watch.`);
  const window = input.windowMinutes ?? DEFAULT_WINDOW_MINUTES;
  if (!Number.isInteger(window) || window < 5 || window > 1440) throw invalid('window_minutes must be an integer 5-1440.');
  const deploy = await deployOf(env, request.id, request.project_id, input.deployRef?.trim().toLowerCase() ?? '', nowMs);
  const existing = await env.DB.prepare(`SELECT ${COLUMNS} FROM post_release_watch WHERE request_id = ? AND deploy_ref = ?`).bind(request.id, deploy.commit).first<WatchRow>();
  if (existing) return { watch: toView(existing), created: false };
  const baseline = (await sentryBaseline(env, request.project_id, Date.parse(deploy.at), input.fetcher ?? fetch)) ?? 0;
  const inserted = await env.DB.prepare(
    `INSERT INTO post_release_watch (request_id, project_id, deploy_ref, deploy_bundle_id, window_minutes, baseline_error_rate, release_at, started_at, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (request_id, deploy_ref) DO NOTHING`,
  ).bind(request.id, request.project_id, deploy.commit, deploy.bundle_id, window, baseline, deploy.at, iso(nowMs), iso(nowMs + window * 60_000)).run();
  const row = await env.DB.prepare(`SELECT ${COLUMNS} FROM post_release_watch WHERE request_id = ? AND deploy_ref = ?`).bind(request.id, deploy.commit).first<WatchRow>();
  if (!row) throw new Error('Post-release watch vanished after its insert.');
  return { watch: toView(row), created: (inserted.meta.changes ?? 0) === 1 };
}

// ---------- check ----------

export interface CheckDeps { fetcher?: Fetch; now?: number }

async function thresholdsOf(env: Env): Promise<Thresholds> {
  return parseThresholds(await getSetting(env, THRESHOLDS_KEY));
}

const readingToSignal = (r: SentryReading): Signals['sentry'] => (r.status === 'ok' ? { issues: r.issues, events: r.events } : null);

interface CheckPatch { state: WatchState; reason: string; plan: string }

/**
 * One check of an open watch. Every write is guarded by `state = 'watching'` and its row count is checked, so two ticks
 * (or a tick and a manual run) can never both settle the watch or both file its incident.
 */
export async function checkWatch(env: Env, row: WatchRow, deps: CheckDeps = {}): Promise<WatchView> {
  if (row.state !== 'watching') return toView(row);
  const nowMs = deps.now ?? Date.now();
  const fetcher = deps.fetcher ?? fetch;
  const probes = await activeProbes(env, row.project_id);
  const results = await runProbes(fetcher, probes);
  const reading = await readSentry(env, row.project_id, Date.parse(row.release_at), nowMs, fetcher);
  const streak = results.some((p) => !p.ok) ? row.probe_fail_streak + 1 : 0;
  const signal = results.length > 0 || reading.status === 'ok';
  const decision = decideCanary({
    probes: results, probe_fail_streak: streak, sentry: readingToSignal(reading),
    elapsed_minutes: (nowMs - Date.parse(row.release_at)) / 60_000, baseline_per_hour: row.baseline_error_rate,
  }, await thresholdsOf(env));
  const evidence = { at: iso(nowMs), probes: results, sentry: reading.status === 'ok' ? { new_issues: decision.new_issues, events: reading.events } : { status: reading.status }, decision };
  const signalsSeen = row.signals_seen + (signal ? 1 : 0);
  const ended = nowMs >= Date.parse(row.expires_at);

  let patch: CheckPatch | null = null;
  if (decision.verdict === 'regressed') {
    // A real regression must never expire silently: when the plan cannot be built it is recorded empty and the incident still opens.
    let plan: RollbackPlan;
    try {
      plan = await buildRollbackPlan(sysCtx(env), row);
    } catch (error) {
      console.error(JSON.stringify({ event: 'post_release_plan_failed', watch: row.id, error: error instanceof Error ? error.message : String(error) }));
      plan = {
        available: false, execute_by: 'deploying session or iMac', project_id: row.project_id,
        from: { commit: row.deploy_ref, bundle_id: row.deploy_bundle_id }, to: null,
        note: 'The rollback plan could not be built: pick the last good release by hand.', steps: [],
      };
    }
    patch = { state: 'regressed', reason: decision.reasons.join('; ').slice(0, 1000), plan: JSON.stringify(plan) };
  } else if (ended) {
    patch = signalsSeen > 0
      ? { state: 'healthy', reason: `No regression through the ${row.window_minutes} minute window.`, plan: '' }
      : { state: 'expired', reason: 'The window ended with no signal: no probe configured and Sentry unreachable or unconfigured.', plan: '' };
  }
  const won = await changedOne(env.DB.prepare(
    `UPDATE post_release_watch SET checks = checks + 1, signals_seen = ?, probe_fail_streak = ?, last_checked_at = ?, last_evidence = ?,
       state = ?, reason = ?, rollback_plan = ?, decided_at = ?
     WHERE id = ? AND state = 'watching'`,
  ).bind(signalsSeen, streak, iso(nowMs), JSON.stringify(evidence), patch?.state ?? 'watching', patch?.reason ?? row.reason, patch?.plan ?? row.rollback_plan, patch ? iso(nowMs) : row.decided_at, row.id), `check of watch ${row.id}`);
  const after = await loadWatch(env, row.id);
  if (!after) throw new Error(`Watch ${row.id} vanished during its check.`);
  if (won && patch?.state === 'regressed') await fileIncidentFor(env, after, { reasons: decision.reasons, probe_failures: decision.probe_failures, sentry_issues: decision.new_issues, error_rate: decision.error_rate ?? undefined });
  return toView((await loadWatch(env, row.id)) ?? after);
}

/** Files the incident of a regressed watch once and records it; a failure is counted and retried by the next tick. */
async function fileIncidentFor(env: Env, row: WatchRow, evidence: IncidentEvidence): Promise<void> {
  const plan = parseJson<RollbackPlan>(row.rollback_plan, 'rollback_plan', row.id);
  if (!plan) throw new Error(`Watch ${row.id} is regressed without a readable rollback plan.`);
  try {
    const filed = await fileIncident(env, row, plan, evidence);
    const recorded = await changedOne(env.DB.prepare(
      'UPDATE post_release_watch SET incident_request_id = ? WHERE id = ? AND incident_request_id IS NULL',
    ).bind(filed.id, row.id), `incident link of watch ${row.id}`);
    if (!recorded) console.warn(JSON.stringify({ event: 'post_release_incident_already_linked', watch: row.id, incident: filed.id }));
    console.warn(JSON.stringify({ event: 'post_release_regressed', watch: row.id, project: row.project_id, incident: requestCode(filed.id), reused: filed.reused }));
  } catch (error) {
    await changedOne(env.DB.prepare('UPDATE post_release_watch SET incident_attempts = incident_attempts + 1 WHERE id = ?').bind(row.id), `incident attempt of watch ${row.id}`);
    console.error(JSON.stringify({ event: 'post_release_incident_failed', watch: row.id, error: error instanceof Error ? error.message : String(error) }));
    throw error;
  }
}

/** Stored evidence of the regression, for a retry: the last check's decision. */
function storedEvidence(row: WatchRow): IncidentEvidence {
  const last = parseJson<{ decision?: { reasons?: string[]; probe_failures?: ProbeResult[]; new_issues?: SentryIssue[]; error_rate?: IncidentEvidence['error_rate'] } }>(row.last_evidence, 'last_evidence', row.id);
  const d = last?.decision;
  return { reasons: d?.reasons?.length ? d.reasons : [row.reason || 'canary regression'], probe_failures: d?.probe_failures ?? [], sentry_issues: d?.new_issues ?? [], error_rate: d?.error_rate ?? undefined };
}

// ---------- manual run, status, rollback record ----------

const latestWatch = (env: Env, requestId: number): Promise<WatchRow | null> =>
  env.DB.prepare(`SELECT ${COLUMNS} FROM post_release_watch WHERE request_id = ? ORDER BY id DESC LIMIT 1`).bind(requestId).first<WatchRow>();

export async function runCheck(ctx: Ctx, requestId: number, deps: CheckDeps = {}): Promise<{ watch: WatchView; checked: boolean }> {
  staffOnly(ctx);
  const row = await latestWatch(ctx.env, requestId);
  if (!row) throw notFound('No post-release watch for this request: start one with start_post_release_watch.');
  if (row.state !== 'watching') return { watch: toView(row), checked: false };
  return { watch: await checkWatch(ctx.env, row, deps), checked: true };
}

export async function watchStatus(ctx: Ctx, input: { requestId?: number; project?: string }): Promise<{ watches: WatchView[]; probes: ProbeRow[]; sentry_configured: boolean }> {
  staffOnly(ctx);
  const env = ctx.env;
  let rows: WatchRow[];
  let project = input.project ?? '';
  if (input.requestId !== undefined) {
    rows = (await env.DB.prepare(`SELECT ${COLUMNS} FROM post_release_watch WHERE request_id = ? ORDER BY id DESC LIMIT 10`).bind(input.requestId).all<WatchRow>()).results;
    project = rows[0]?.project_id ?? '';
  } else if (project !== '') {
    rows = (await env.DB.prepare(`SELECT ${COLUMNS} FROM post_release_watch WHERE project_id = ? ORDER BY id DESC LIMIT 10`).bind(project).all<WatchRow>()).results;
  } else {
    throw invalid('Pass id (a request) or project.');
  }
  return {
    watches: rows.map(toView), probes: project === '' ? [] : await activeProbes(env, project),
    sentry_configured: Boolean(env.SENTRY_AUTH_TOKEN && env.SENTRY_ORG),
  };
}

/** Records that the plan was executed by the deploying session or the iMac (regressed -> rolled_back). */
export async function confirmRollback(ctx: Ctx, requestId: number): Promise<WatchView> {
  staffOnly(ctx);
  const row = await latestWatch(ctx.env, requestId);
  if (!row) throw notFound('No post-release watch for this request.');
  const moved = await changedOne(ctx.env.DB.prepare(
    "UPDATE post_release_watch SET state = 'rolled_back', decided_at = ? WHERE id = ? AND state = 'regressed'",
  ).bind(iso(Date.now()), row.id), `rollback record of watch ${row.id}`);
  if (!moved) throw new AppError(409, 'NOT_REGRESSED', `The watch of ${requestCode(requestId)} is ${row.state}: only a regressed watch can be marked rolled back.`);
  return toView((await loadWatch(ctx.env, row.id)) ?? row);
}

export const parseId = (value: unknown): number => {
  const id = typeof value === 'string' ? parseRequestCode(value) : null;
  if (id === null) throw invalid('id must be a request code such as RT-0012.');
  return id;
};

// ---------- cron ----------

export interface TickReport { started: number; checked: number; settled: number; expired: number; incidents_retried: number; errors: string[] }

/** Delivered requests linked to a recent deploy bundle that has no watch yet: one per bundle, the lowest request id. */
async function autoStartCandidates(env: Env, nowMs: number): Promise<Array<{ request_id: number; project_id: string }>> {
  const { results } = await env.DB.prepare(
    `SELECT l.request_id, b.id AS bundle_id, b.project_id FROM evidence_bundles b
       JOIN evidence_links l ON l.bundle_id = b.id JOIN requests r ON r.id = l.request_id AND r.project_id = b.project_id
      WHERE b.kind = 'deploy' AND b.created_at >= ? AND r.status IN ('delivered', 'accepted')
        AND NOT EXISTS (SELECT 1 FROM post_release_watch w WHERE w.deploy_bundle_id = b.id)
      ORDER BY b.created_at, l.request_id LIMIT 100`,
  ).bind(iso(nowMs - MAX_DEPLOY_AGE_MS)).all<{ request_id: number; bundle_id: string; project_id: string }>();
  const seen = new Set<string>();
  return results.filter((row) => (seen.has(row.bundle_id) ? false : (seen.add(row.bundle_id), true)));
}

/**
 * The cron job `post_release_watch`: starts watches for fresh deploys, checks every due watch, closes overdue ones as
 * expired, and retries incidents of regressed watches that have none. One watch failing never stops the others; the
 * errors are collected and thrown at the end so the scheduler records the failure.
 */
export async function runPostReleaseWatch(env: Env, now = Date.now(), deps: CheckDeps = {}): Promise<TickReport> {
  const report: TickReport = { started: 0, checked: 0, settled: 0, expired: 0, incidents_retried: 0, errors: [] };
  const guard = async (label: string, work: () => Promise<void>): Promise<void> => {
    try {
      await work();
    } catch (error) {
      report.errors.push(`${label}: ${error instanceof Error ? error.message : String(error)}`.slice(0, 300));
    }
  };
  let candidates: Awaited<ReturnType<typeof autoStartCandidates>> = [];
  await guard('auto_start', async () => { candidates = await autoStartCandidates(env, now); });
  for (const candidate of candidates) {
    await guard(`start ${requestCode(candidate.request_id)}`, async () => {
      // A project with no probe and no Sentry has nothing to observe: no watch is opened for it.
      if ((await activeProbes(env, candidate.project_id)).length === 0 && !(env.SENTRY_AUTH_TOKEN && env.SENTRY_ORG)) return;
      if ((await startWatch(env, { requestId: candidate.request_id, fetcher: deps.fetcher, nowMs: now })).created) report.started += 1;
    });
  }
  const open = (await env.DB.prepare(`SELECT ${COLUMNS} FROM post_release_watch WHERE state = 'watching' ORDER BY expires_at LIMIT ?`).bind(ACTIVE_BATCH).all<WatchRow>()).results;
  for (const row of open) {
    await guard(`watch ${row.id}`, async () => {
      const expiresMs = Date.parse(row.expires_at);
      if (isOverdue(now, expiresMs)) {
        const closed = await changedOne(env.DB.prepare(
          "UPDATE post_release_watch SET state = 'expired', reason = ?, decided_at = ? WHERE id = ? AND state = 'watching'",
        ).bind('The window plus grace ended before a final check completed.', iso(now), row.id), `expiry of watch ${row.id}`);
        if (closed) report.expired += 1;
        return;
      }
      const every = checkEveryMinutes(await activeProbes(env, row.project_id));
      if (!isDue(row.last_checked_at === '' ? null : Date.parse(row.last_checked_at), now, every, expiresMs)) return;
      const view = await checkWatch(env, row, { ...deps, now });
      report.checked += 1;
      if (view.state !== 'watching') report.settled += 1;
    });
  }
  const orphans = (await env.DB.prepare(
    `SELECT ${COLUMNS} FROM post_release_watch WHERE state = 'regressed' AND incident_request_id IS NULL AND incident_attempts < ? ORDER BY id LIMIT 10`,
  ).bind(MAX_INCIDENT_ATTEMPTS).all<WatchRow>()).results;
  for (const row of orphans) {
    // A fresh failure of this very tick already counted its attempt; do not retry it in the same tick.
    if (report.errors.some((e) => e.startsWith(`watch ${row.id}:`))) continue;
    await guard(`incident ${row.id}`, async () => { await fileIncidentFor(env, row, storedEvidence(row)); report.incidents_retried += 1; });
  }
  if (report.errors.length > 0) {
    console.error(JSON.stringify({ event: 'post_release_tick_errors', errors: report.errors }));
    throw new Error(`post_release_watch: ${report.errors.length} error(s): ${report.errors[0]}`);
  }
  return report;
}
