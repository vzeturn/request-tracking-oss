import { forbidden, invalid, type Actor, type Env } from '../env';
import { requestCode } from '../shared';
import type { Ctx } from './context';
import { getSetting, setSetting } from './settings';
import { activeProbes, checkProbeUrl, type Fetch } from './postReleaseSignals';
import { createRequest } from './requests';
import type { LogLine } from './logSignals';

/**
 * Per-project SLO and weekly error budget (RT-1167, ADR 0143). Every active project has three objectives (availability,
 * p95 latency, error rate). They are measured by a synthetic probe (its registered probes, else its Fly app's front page)
 * on each 5-minute cron and by the log sweep. Budget is counted per UTC week (Monday 00:00); when a project has spent it,
 * its not-yet-started feature work is held back from the dispatcher and one reliability request is filed for it. A budget
 * that is spent in a new week is judged afresh, so the hold lifts by itself once the project is healthy again.
 */

export const DEFAULT_TARGETS = { availability: 0.995, p95_ms: 1500, error_rate: 0.01 };
/** A week with fewer probes than this is too thin to spend a budget (one blip is noise). */
export const MIN_PROBES = 12;
/** Log lines needed before the log error ratio is trusted over the probe failure ratio. */
export const MIN_LOG_LINES = 20;
/** Allowed share of probes slower than the p95 target. */
const SLOW_ALLOWED = 0.05;
const PROBE_TIMEOUT_MS = 8_000;
const MAX_URLS = 40;
const KEEP_DAYS = 35;
const DAY = 86_400_000;
export const SLO_ACTOR: Actor = { kind: 'agent', id: 'system:slo', name: 'AI hub (SLO)', source: 'mcp' };
/** Request types that are new feature work; bugs, reports, data and questions always flow (they are how reliability gets fixed). */
export const FEATURE_TYPES = ['feature', 'change', 'ui', 'integration'];

/** SQL guard for dispatch candidates (alias r): false for approved feature work of a project whose budget is spent. */
export const SLO_ALLOWS = `NOT (r.status = 'approved' AND r.unblocker = 0 AND r.type IN (${FEATURE_TYPES.map((t) => `'${t}'`).join(', ')})
  AND COALESCE(r.origin_key, '') NOT LIKE 'slo:%' AND EXISTS (SELECT 1 FROM slo_blocks sb WHERE sb.project_id = r.project_id))`;

export interface Targets { availability: number; p95_ms: number; error_rate: number }
interface Sample { source: string; ok: number; latency_ms: number | null; lines: number; errors: number }
export interface Measure { probes: number; availability: number | null; p95_ms: number | null; error_rate: number | null; error_source: 'logs' | 'probes' | null; log_lines: number }
export interface Consumed { availability: number; latency: number; errors: number; max: number }
export type SloState = 'no_data' | 'ok' | 'warn' | 'exhausted';
export interface ProjectSloRow {
  project_id: string; name: string; targets: Targets; week: string; state: SloState;
  d7: Measure; week_measure: Measure; consumed: Consumed; blocked: boolean; block_since: string; reliability_request: string; simulated: boolean;
}

const iso = (ms: number): string => new Date(ms).toISOString();

/** Monday 00:00 UTC of the week holding `ms`. */
export function weekStart(ms: number): number {
  const d = new Date(ms);
  const day = (d.getUTCDay() + 6) % 7;
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - day);
}

export function percentile95(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil(sorted.length * 0.95) - 1)] ?? null;
}

export function measure(samples: Sample[]): Measure {
  const probes = samples.filter((s) => s.source === 'probe');
  const logs = samples.filter((s) => s.source === 'log');
  const okProbes = probes.filter((s) => s.ok === 1);
  const lines = logs.reduce((n, s) => n + s.lines, 0);
  const logErrors = logs.reduce((n, s) => n + s.errors, 0);
  const availability = probes.length ? okProbes.length / probes.length : null;
  const useLogs = lines >= MIN_LOG_LINES;
  return {
    probes: probes.length, availability,
    p95_ms: percentile95(okProbes.map((s) => s.latency_ms ?? 0)),
    error_rate: useLogs ? logErrors / lines : availability === null ? null : 1 - availability,
    error_source: useLogs ? 'logs' : availability === null ? null : 'probes', log_lines: lines,
  };
}

/** Share of each budget spent: 1 = exactly spent. Too few probes spend nothing (see MIN_PROBES). */
export function consume(samples: Sample[], targets: Targets): Consumed {
  const m = measure(samples);
  const slow = samples.filter((s) => s.source === 'probe' && s.ok === 1 && (s.latency_ms ?? 0) > targets.p95_ms).length;
  const okProbes = samples.filter((s) => s.source === 'probe' && s.ok === 1).length;
  const thin = m.probes < MIN_PROBES && m.log_lines < MIN_LOG_LINES;
  const availability = m.availability === null || m.probes < MIN_PROBES ? 0 : (1 - m.availability) / (1 - targets.availability);
  const latency = okProbes < MIN_PROBES ? 0 : slow / okProbes / SLOW_ALLOWED;
  const errors = thin || m.error_rate === null ? 0 : m.error_rate / targets.error_rate;
  return { availability, latency, errors, max: Math.max(availability, latency, errors) };
}

export const stateOf = (c: Consumed, probes: number): SloState => (probes === 0 ? 'no_data' : c.max >= 1 ? 'exhausted' : c.max >= 0.5 ? 'warn' : 'ok');

async function targetsOf(env: Env, projectId: string): Promise<Targets> {
  const row = await env.DB.prepare('SELECT availability, p95_ms, error_rate FROM project_slo WHERE project_id = ?').bind(projectId).first<Targets>();
  return row ?? { ...DEFAULT_TARGETS };
}

/** Every active project gets its default targets once; existing targets are never touched. */
export async function ensureTargets(env: Env, now: number): Promise<number> {
  const r = await env.DB.prepare(
    `INSERT OR IGNORE INTO project_slo (project_id, availability, p95_ms, error_rate, updated_at)
     SELECT id, ?, ?, ?, ? FROM projects WHERE active = 1`,
  ).bind(DEFAULT_TARGETS.availability, DEFAULT_TARGETS.p95_ms, DEFAULT_TARGETS.error_rate, iso(now)).run();
  return r.meta.changes ?? 0;
}

export async function setTargets(ctx: Ctx, input: Record<string, unknown>): Promise<Targets & { project_id: string }> {
  if (ctx.actor.kind !== 'owner' && ctx.actor.kind !== 'agent') throw forbidden();
  const project = typeof input.project === 'string' ? input.project.trim() : '';
  if (!(await ctx.env.DB.prepare('SELECT id FROM projects WHERE id = ?').bind(project).first())) throw invalid(`Unknown project: ${project}.`);
  const current = await targetsOf(ctx.env, project);
  const num = (key: keyof Targets, min: number, max: number): number => {
    const v = input[key];
    if (v === undefined) return current[key];
    if (typeof v !== 'number' || !Number.isFinite(v) || v < min || v > max) throw invalid(`${key} must be a number ${min}-${max}.`);
    return v;
  };
  const next: Targets = { availability: num('availability', 0.5, 0.99999), p95_ms: Math.round(num('p95_ms', 50, 60_000)), error_rate: num('error_rate', 0.00001, 0.5) };
  await ctx.env.DB.prepare(
    `INSERT INTO project_slo (project_id, availability, p95_ms, error_rate, updated_at) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (project_id) DO UPDATE SET availability = excluded.availability, p95_ms = excluded.p95_ms, error_rate = excluded.error_rate, updated_at = excluded.updated_at`,
  ).bind(project, next.availability, next.p95_ms, next.error_rate, iso(Date.now())).run();
  return { project_id: project, ...next };
}

// ---------- measuring ----------

interface Target { project: string; url: string; expect: number | null }

async function probeTargets(env: Env): Promise<Target[]> {
  const { results: projects } = await env.DB.prepare('SELECT id FROM projects WHERE active = 1 ORDER BY id').all<{ id: string }>();
  const out: Target[] = [];
  for (const { id } of projects) {
    const probes = await activeProbes(env, id);
    if (probes.length) { for (const p of probes) out.push({ project: id, url: p.url, expect: p.expect_status }); continue; }
    // No registered probe: the front page of the project's Fly app counts as up on any answer below 500 (it may ask for a login).
    const { results: apps } = await env.DB.prepare("SELECT app FROM infra_apps WHERE project_id = ? AND role = 'app' ORDER BY app LIMIT 2").bind(id).all<{ app: string }>();
    for (const a of apps) out.push({ project: id, url: `https://${a.app}.fly.dev/`, expect: null });
  }
  return out.slice(0, MAX_URLS);
}

async function timedProbe(fetcher: Fetch, t: Target): Promise<{ ok: number; latency: number | null }> {
  const started = Date.now();
  try {
    const res = await fetcher(checkProbeUrl(t.url), { method: 'GET', redirect: 'manual', signal: AbortSignal.timeout(PROBE_TIMEOUT_MS), headers: { 'user-agent': 'rt-hub-slo/1' } });
    await res.body?.cancel();
    const latency = Date.now() - started;
    return { ok: (t.expect === null ? res.status < 500 : res.status === t.expect) ? 1 : 0, latency };
  } catch (error) {
    console.warn(JSON.stringify({ event: 'slo_probe_failed', project: t.project, error: error instanceof Error ? error.name : 'fetch failed' }));
    return { ok: 0, latency: null };
  }
}

/** One synthetic probe round: a sample per URL. Returns how many samples were stored. */
export async function runSloProbes(env: Env, now: number, fetcher: Fetch = fetch): Promise<number> {
  const targets = await probeTargets(env);
  const done = await Promise.all(targets.map((t) => timedProbe(fetcher, t)));
  if (done.length === 0) return 0;
  await env.DB.batch(targets.map((t, i) => env.DB.prepare(
    "INSERT INTO slo_samples (project_id, ts, source, ok, latency_ms) VALUES (?, ?, 'probe', ?, ?)",
  ).bind(t.project, iso(now), done[i]!.ok, done[i]!.latency)));
  await env.DB.prepare('DELETE FROM slo_samples WHERE ts < ?').bind(iso(now - KEEP_DAYS * DAY)).run();
  return done.length;
}

const ERROR_LINE = /\b(error|fatal|panic|critical)\b|\b(status|HTTP\/\d(\.\d)?"?)[=: ]+5\d\d\b/i;

/** The log sweep's read of one app: how many lines, how many of them errors (RT-1167). */
export async function recordLogSample(env: Env, projectId: string, now: number, lines: LogLine[]): Promise<void> {
  if (lines.length === 0) return;
  const errors = lines.filter((l) => /^(error|fatal|critical)$/i.test(l.level) || ERROR_LINE.test(l.message)).length;
  await env.DB.prepare("INSERT INTO slo_samples (project_id, ts, source, ok, lines, errors) VALUES (?, ?, 'log', 1, ?, ?)")
    .bind(projectId, iso(now), lines.length, errors).run();
}

// ---------- budget ----------

async function samplesOf(env: Env, projectId: string, since: number, simulated: boolean): Promise<Sample[]> {
  const { results } = await env.DB.prepare(
    `SELECT source, ok, latency_ms, lines, errors FROM slo_samples WHERE project_id = ? AND ts >= ? AND (simulated = 0 OR ?) ORDER BY ts`,
  ).bind(projectId, iso(since), simulated ? 1 : 0).all<Sample>();
  return results;
}

async function rowOf(env: Env, p: { id: string; name: string }, now: number, simulated: boolean): Promise<ProjectSloRow> {
  const targets = await targetsOf(env, p.id);
  const start = weekStart(now);
  const [d7, week] = [await samplesOf(env, p.id, now - 7 * DAY, simulated), await samplesOf(env, p.id, start, simulated)];
  const consumed = consume(week, targets);
  const block = await env.DB.prepare('SELECT since, request_id, simulated FROM slo_blocks WHERE project_id = ?').bind(p.id)
    .first<{ since: string; request_id: number | null; simulated: number }>();
  return {
    project_id: p.id, name: p.name, targets, week: iso(start).slice(0, 10), state: stateOf(consumed, week.filter((s) => s.source === 'probe').length),
    d7: measure(d7), week_measure: measure(week), consumed, blocked: block !== null, block_since: block?.since ?? '',
    reliability_request: block?.request_id ? requestCode(block.request_id) : '', simulated: block?.simulated === 1,
  };
}

export async function sloReport(env: Env, now: number, project = ''): Promise<{ generated_at: string; rows: ProjectSloRow[] }> {
  const { results } = await env.DB.prepare(
    `SELECT id, name FROM projects WHERE active = 1 AND (? = '' OR id = ?) ORDER BY sort, name`,
  ).bind(project, project).all<{ id: string; name: string }>();
  const rows: ProjectSloRow[] = [];
  for (const p of results) rows.push(await rowOf(env, p, now, false));
  return { generated_at: iso(now), rows };
}

const reasonOf = (row: ProjectSloRow): string => {
  const c = row.consumed;
  const worst = c.availability >= c.latency && c.availability >= c.errors ? 'sẵn sàng' : c.latency >= c.errors ? 'độ trễ p95' : 'tỉ lệ lỗi';
  return `Ngân sách lỗi tuần ${row.week} đã dùng ${Math.round(c.max * 100)}% (nặng nhất: ${worst}).`;
};

async function fileReliability(env: Env, row: ProjectSloRow): Promise<number | null> {
  const key = `slo:${row.project_id}:${row.week}`;
  const open = await env.DB.prepare("SELECT id FROM requests WHERE origin_key = ? ORDER BY id LIMIT 1").bind(key).first<{ id: number }>();
  if (open) return open.id;
  const pending: Promise<unknown>[] = [];
  const ctx: Ctx = { env, actor: SLO_ACTOR, defer: (work) => { pending.push(work); } };
  const m = row.week_measure;
  const created = await createRequest(ctx, {
    project_id: row.project_id, type: 'bug', severity: 'major', priority: 'high',
    title: `Độ tin cậy: ${row.name} hết ngân sách lỗi tuần ${row.week}`.slice(0, 150),
    description: [
      `${reasonOf(row)} Việc tính năng mới của dự án đang bị giữ lại cho tới khi ngân sách phục hồi (tuần sau hoặc khi số đo về dưới ngưỡng).`, '',
      `- Mục tiêu: sẵn sàng ${(row.targets.availability * 100).toFixed(2)}%, p95 ≤ ${row.targets.p95_ms} ms, lỗi ≤ ${(row.targets.error_rate * 100).toFixed(2)}%.`,
      `- Đo tuần này: ${m.probes} lượt probe, sẵn sàng ${m.availability === null ? '—' : (m.availability * 100).toFixed(2) + '%'}, p95 ${m.p95_ms ?? '—'} ms, lỗi ${m.error_rate === null ? '—' : (m.error_rate * 100).toFixed(2) + '%'} (${m.error_source ?? 'không có số liệu'}).`,
      'Tìm nguyên nhân qua log Fly/Sentry và sửa; xong thì số đo tự phục hồi.',
    ].join('\n'),
  }, { origin: 'ai_upgrade', originKey: key, approveNow: true });
  for (const o of await Promise.allSettled(pending)) {
    if (o.status === 'rejected') console.error(JSON.stringify({ event: 'slo_request_side_effect_failed', error: o.reason instanceof Error ? o.reason.message : String(o.reason) }));
  }
  return created.id;
}

/** Opens or lifts the hold of every active project from its week's budget. Returns the projects held and lifted. */
export async function reconcileBlocks(env: Env, now: number): Promise<{ held: string[]; lifted: string[]; filed: string[] }> {
  await ensureTargets(env, now);
  const out = { held: [] as string[], lifted: [] as string[], filed: [] as string[] };
  for (const row of (await sloReport(env, now)).rows) {
    if (row.state === 'exhausted' && !row.blocked) {
      let id: number | null = null;
      try {
        id = await fileReliability(env, row);
      } catch (error) {
        console.error(JSON.stringify({ event: 'slo_request_failed', project: row.project_id, error: error instanceof Error ? error.message : String(error) }));
      }
      await env.DB.prepare('INSERT OR REPLACE INTO slo_blocks (project_id, week, since, consumed, reason, request_id, simulated) VALUES (?, ?, ?, ?, ?, ?, 0)')
        .bind(row.project_id, row.week, iso(now), row.consumed.max, reasonOf(row), id).run();
      out.held.push(row.project_id);
      if (id !== null) out.filed.push(requestCode(id));
      console.warn(JSON.stringify({ event: 'slo_budget_exhausted', project: row.project_id, consumed: row.consumed.max }));
    } else if (row.state === 'exhausted' && row.blocked && !row.simulated && !row.reliability_request) {
      // The request could not be filed when the hold was placed: try again, the hold stays.
      const id = await fileReliability(env, row).catch((error: unknown) => { console.error(JSON.stringify({ event: 'slo_request_failed', project: row.project_id, error: String(error) })); return null; });
      if (id !== null) { await env.DB.prepare('UPDATE slo_blocks SET request_id = ? WHERE project_id = ?').bind(id, row.project_id).run(); out.filed.push(requestCode(id)); }
    } else if (row.state !== 'exhausted' && row.blocked && !row.simulated) {
      await env.DB.prepare('DELETE FROM slo_blocks WHERE project_id = ? AND simulated = 0').bind(row.project_id).run();
      out.lifted.push(row.project_id);
    }
  }
  return out;
}

/** Cron job: probe, then settle the holds. */
export async function runProjectSlo(env: Env, now: number, fetcher: Fetch = fetch): Promise<{ probes: number; held: string[]; lifted: string[] }> {
  const probes = await runSloProbes(env, now, fetcher);
  const { held, lifted } = await reconcileBlocks(env, now);
  return { probes, held, lifted };
}

export interface Simulation {
  project: string; at: string; before: ProjectSloRow; after: ProjectSloRow; blocked: boolean; held_requests: number;
  would_file: string; cleaned: boolean;
}

/**
 * Acceptance drill: injects a burst of failed probes into the project's current week, checks that the budget reads as
 * spent, that a hold would be placed and how many approved feature requests the dispatcher would then keep back, and
 * removes every trace before returning. A real hold of the project is never touched.
 */
export async function simulateBreach(ctx: Ctx, projectId: string, now: number): Promise<Simulation> {
  if (ctx.actor.kind !== 'owner' && ctx.actor.kind !== 'agent') throw forbidden();
  const env = ctx.env;
  const p = await env.DB.prepare('SELECT id, name FROM projects WHERE id = ? AND active = 1').bind(projectId).first<{ id: string; name: string }>();
  if (!p) throw invalid(`Unknown or inactive project: ${projectId}.`);
  const real = await env.DB.prepare('SELECT 1 AS x FROM slo_blocks WHERE project_id = ? AND simulated = 0').bind(projectId).first();
  const before = await rowOf(env, p, now, false);
  // One statement, however many probes the week already holds: failures equal to the week's probes (plus a floor) always spend the budget.
  const failures = Math.max(MIN_PROBES * 5, before.week_measure.probes + 1);
  await env.DB.prepare(
    `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?)
     INSERT INTO slo_samples (project_id, ts, source, ok, latency_ms, simulated) SELECT ?, ?, 'probe', 0, NULL, 1 FROM n`,
  ).bind(failures, projectId, iso(now)).run();
  try {
    const after = await rowOf(env, p, now, true);
    if (after.state === 'exhausted' && !real) {
      await env.DB.prepare('INSERT OR IGNORE INTO slo_blocks (project_id, week, since, consumed, reason, request_id, simulated) VALUES (?, ?, ?, ?, ?, NULL, 1)')
        .bind(projectId, after.week, iso(now), after.consumed.max, reasonOf(after)).run();
    }
    const held = await env.DB.prepare(`SELECT COUNT(*) AS n FROM requests r WHERE r.project_id = ? AND r.status = 'approved' AND NOT (${SLO_ALLOWS})`)
      .bind(projectId).first<{ n: number }>();
    const result: Simulation = {
      project: projectId, at: iso(now), before, after, blocked: after.state === 'exhausted' && (await rowOf(env, p, now, true)).blocked,
      held_requests: held?.n ?? 0, would_file: `Độ tin cậy: ${p.name} hết ngân sách lỗi tuần ${after.week}`, cleaned: false,
    };
    return result;
  } finally {
    await env.DB.prepare('DELETE FROM slo_samples WHERE simulated = 1 AND project_id = ?').bind(projectId).run();
    await env.DB.prepare('DELETE FROM slo_blocks WHERE project_id = ? AND simulated = 1').bind(projectId).run();
  }
}

/** Stores the last drill so the console can show it (the drill itself leaves no other trace). */
export async function runSimulation(ctx: Ctx, projectId: string, now: number): Promise<Simulation> {
  const sim = await simulateBreach(ctx, projectId, now);
  const cleaned = { ...sim, cleaned: true };
  await setSetting(ctx.env, 'slo_last_simulation', JSON.stringify({ project: cleaned.project, at: cleaned.at, blocked: cleaned.blocked, held_requests: cleaned.held_requests, state: cleaned.after.state, consumed: cleaned.after.consumed.max }), iso(now));
  return cleaned;
}

export async function lastSimulation(env: Env): Promise<Record<string, unknown> | null> {
  const raw = await getSetting(env, 'slo_last_simulation');
  if (!raw) return null;
  try {
    return JSON.parse(raw) as Record<string, unknown>;
  } catch (error) {
    console.warn(JSON.stringify({ event: 'slo_last_simulation_unreadable', error: String(error) }));
    return null;
  }
}
