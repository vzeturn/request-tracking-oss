import { AppError, forbidden, invalid, notFound, nowIso, type Env } from '../env';
import { requestCode } from '../shared';
import { eventStmt, isStaff, type Ctx } from './context';
import { sha256Hex } from './evidenceSign';
import {
  describeSpec, evaluateHttp, extractChecks, mutationOf, playwrightScript, validateHttpSpec,
  type CheckKind, type CheckSpec, type Extraction, type HttpProbeSpec, type HttpResponse, type PlaywrightSpec,
} from './acceptanceChecks';
import { browserUiRunner, demoOrigin, retarget, validateUiSpec, type UiRunner } from './acceptUiRun';

/**
 * Stores, runs and scores the acceptance checks of a request (RT-1050 slice D, ADR 0136). http_probe checks run here with
 * fetch; playwright and dl_agent_aggregate checks are stored (and a Playwright script emitted) with the honest status
 * `stored_not_run`, because the Worker has no data agent. Since RT-1473 (ADR 0159) a playwright check runs read-only in
 * the Worker browser on a manual run (run_acceptance_checks, the acceptance sweep), on the project's hosts or, with
 * target "demo", on its registered demo; at most MAX_UI_RUNS per run, never at deliver.
 */

export const PROBE_TIMEOUT_MS = 8000;
const MAX_BODY_BYTES = 256 * 1024;
const MAX_HOPS = 3;
const MIN_SKIP_REASON = 10;
const MAX_DETAIL = 400;

export type RunStatus = 'pass' | 'fail' | 'error' | 'stored_not_run';
export const MAX_UI_RUNS = 3;
/** The acceptance sweep reruns a browser check at most this often; an explicit run_acceptance_checks call always runs. */
export const UI_SWEEP_RERUN_MS = 6 * 60 * 60 * 1000;
/** uiMinAgeMs: a playwright check whose browser result (pass/fail/error) is younger keeps it instead of opening the browser. */
export interface RunDeps { fetchImpl?: typeof fetch; timeoutMs?: number; ui?: UiRunner | null; target?: 'stored' | 'demo'; uiMinAgeMs?: number }
interface UiCtx { runner: UiRunner | null; hosts: string[]; project: string[]; demo: string; target: 'stored' | 'demo'; left: number }

interface CheckRow {
  id: number; request_id: number; project_id: string; criterion_index: number; criterion: string; kind: CheckKind; spec: string;
  script: string; host: string; state: string; regression: number; mutation_score: number | null; last_status: string; last_run_at: string | null;
}
export interface RunResult {
  check_id: number; kind: CheckKind; criterion_index: number; summary: string; status: RunStatus; http_status: number | null;
  detail: string; mutants_total: number; mutants_caught: number; survivors: string[];
}
export interface RunReport {
  request_id: string;
  results: RunResult[];
  summary: { total: number; pass: number; fail: number; error: number; not_run: number };
  mutation: { total: number; caught: number; score: number | null };
  unchecked: Extraction['unchecked'];
  partial: Extraction['partial'];
}

const clip = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max - 1)}…` : text);
const hostOf = (url: string): string => {
  try {
    return new URL(url).host.toLowerCase();
  } catch {
    return '';
  }
};

function requireStaff(ctx: Ctx): void {
  if (!isStaff(ctx)) throw forbidden();
}

/**
 * The project's own hosts, the only ones a check may probe: the host of its admin console (project_ops) first, then the
 * hosts of its http verifiers (registered by the owner or the iMac agent). Criteria text can never add a host.
 */
export async function projectHosts(db: D1Database, projectId: string): Promise<string[]> {
  const ops = await db.prepare('SELECT mcp_url FROM project_ops WHERE project_id = ?').bind(projectId).first<{ mcp_url: string }>();
  const { results } = await db.prepare("SELECT target FROM verifiers WHERE project_id = ? AND invocation = 'http' ORDER BY partner_group, name")
    .bind(projectId).all<{ target: string }>();
  return [...new Set([ops?.mcp_url ?? '', ...results.map((r) => r.target)].map(hostOf).filter(Boolean))];
}

async function readCapped(res: Response): Promise<string> {
  if (!res.body) return '';
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let text = '';
  let bytes = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done || !value) break;
    bytes += value.byteLength;
    text += decoder.decode(value, { stream: true });
    if (bytes >= MAX_BODY_BYTES) { await reader.cancel(); break; }
  }
  return text;
}

/**
 * One GET/HEAD with a timeout. Redirects are followed by hand and only to another page of the same host (never off the
 * project's host); a probe that expects a 3xx is not redirected. Throws on network failure or timeout.
 */
export async function probe(spec: HttpProbeSpec, hosts: string[], deps: RunDeps = {}): Promise<HttpResponse> {
  const doFetch = deps.fetchImpl ?? fetch;
  const wantsRedirect = spec.expect_status !== null && spec.expect_status >= 300 && spec.expect_status < 400 && !spec.negate_status;
  let url = spec.url;
  for (let hop = 0; ; hop++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), deps.timeoutMs ?? PROBE_TIMEOUT_MS);
    let res: Response;
    let body = '';
    try {
      res = await doFetch(url, { method: spec.method, redirect: 'manual', signal: controller.signal, headers: { 'User-Agent': 'rt-acceptance-check/1', Accept: '*/*' } });
      body = spec.method === 'HEAD' ? '' : await readCapped(res);
    } catch (error) {
      if (controller.signal.aborted) throw new Error(`timeout after ${deps.timeoutMs ?? PROBE_TIMEOUT_MS} ms`);
      throw error;
    } finally {
      clearTimeout(timer);
    }
    const location = res.headers.get('Location');
    if (res.status >= 300 && res.status < 400 && location && !wantsRedirect && hop < MAX_HOPS) {
      let next: string;
      try {
        next = new URL(location, url).toString();
      } catch {
        return { status: res.status, body };
      }
      const check = validateHttpSpec({ ...spec, url: next }, hosts);
      if (typeof check === 'string') return { status: res.status, body }; // off-host or unusable: the 3xx itself is the answer
      url = check.url;
      continue;
    }
    return { status: res.status, body };
  }
}

async function runUi(spec: CheckSpec, ui: UiCtx, result: RunResult): Promise<void> {
  if (ui.target === 'demo' && !ui.demo) { result.status = 'stored_not_run'; result.detail = 'no enabled demo in the demo registry for this project'; return; }
  const moved = ui.target === 'demo' ? retarget(spec as PlaywrightSpec, ui.demo, ui.project) : spec;
  const valid = validateUiSpec(moved, ui.hosts);
  if (typeof valid === 'string') { result.detail = valid; return; }
  if (ui.left <= 0) { result.status = 'stored_not_run'; result.detail = `UI run cap (${MAX_UI_RUNS} per run) reached; stored, not run`; return; }
  ui.left -= 1;
  const out = await (ui.runner as UiRunner)(valid, ui.hosts);
  result.status = out.status === 'not_run' ? 'stored_not_run' : out.status;
  result.detail = `${ui.target === 'demo' ? `demo ${ui.demo}: ` : ''}${out.detail}`;
}

async function runOne(ctx: Ctx, check: CheckRow, hosts: string[], trigger: 'deliver' | 'manual', deps: RunDeps, ui: UiCtx): Promise<RunResult> {
  const result: RunResult = {
    check_id: check.id, kind: check.kind, criterion_index: check.criterion_index, summary: '', status: 'error', http_status: null,
    detail: '', mutants_total: 0, mutants_caught: 0, survivors: [],
  };
  const started = Date.now();
  let spec: CheckSpec | null = null;
  try {
    spec = JSON.parse(check.spec) as CheckSpec;
    result.summary = describeSpec(check.kind, spec);
  } catch (error) {
    result.detail = `stored spec is not readable: ${String(error)}`;
  }
  if (spec && check.kind === 'http_probe') {
    const valid = validateHttpSpec(spec, hosts);
    if (typeof valid === 'string') {
      result.detail = valid;
    } else {
      try {
        const res = await probe(valid, hosts, deps);
        const verdict = evaluateHttp(valid, res);
        result.http_status = res.status;
        result.status = verdict.pass ? 'pass' : 'fail';
        result.detail = verdict.reasons.join('; ');
        if (verdict.pass) {
          const m = mutationOf(valid, res);
          Object.assign(result, { mutants_total: m.total, mutants_caught: m.caught, survivors: m.survivors });
        }
      } catch (error) {
        result.detail = `no response: ${error instanceof Error ? error.message : String(error)}`;
      }
    }
  } else if (spec && check.kind === 'playwright' && ui.runner) {
    await runUi(spec, ui, result);
  } else if (spec) {
    result.status = 'stored_not_run';
    result.detail = `no ${check.kind === 'playwright' ? 'browser' : 'data agent'} runner in the Worker; stored for regression, not run`;
  }
  result.detail = clip(result.detail, MAX_DETAIL);
  const at = nowIso();
  const score = result.mutants_total > 0 ? result.mutants_caught / result.mutants_total : null;
  const db = ctx.env.DB;
  const out = await db.batch([
    db.prepare(
      `INSERT INTO acceptance_check_runs (check_id, request_id, status, http_status, detail, mutants_total, mutants_caught, duration_ms, trigger_kind, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(check.id, check.request_id, result.status, result.http_status, result.detail, result.mutants_total, result.mutants_caught, Date.now() - started, trigger, at),
    db.prepare('UPDATE acceptance_checks SET last_status = ?, last_run_at = ?, mutation_score = ?, updated_at = ? WHERE id = ?')
      .bind(result.status, at, score, at, check.id),
  ]);
  if (Number(out[1]?.meta?.changes ?? 0) !== 1) throw new AppError(500, 'INTERNAL', `Acceptance check ${check.id} vanished while its run was recorded.`);
  return result;
}

const SELECT_CHECK = `SELECT id, request_id, project_id, criterion_index, criterion, kind, spec, script, host, state, regression, mutation_score, last_status, last_run_at
  FROM acceptance_checks`;

async function requestRow(db: D1Database, requestId: number): Promise<{ id: number; project_id: string; acceptance_criteria: string }> {
  const row = await db.prepare('SELECT id, project_id, acceptance_criteria FROM requests WHERE id = ?').bind(requestId)
    .first<{ id: number; project_id: string; acceptance_criteria: string }>();
  if (!row) throw notFound();
  return row;
}

const UI_RESULTS = new Set(['pass', 'fail', 'error']);

/** The stored browser result of a playwright check when it is fresh enough to keep (sweep rounds), else null. */
function keptUi(check: CheckRow, deps: RunDeps): RunResult | null {
  if (deps.uiMinAgeMs === undefined || check.kind !== 'playwright' || !UI_RESULTS.has(check.last_status) || !check.last_run_at) return null;
  if (Date.now() - Date.parse(check.last_run_at) >= deps.uiMinAgeMs) return null;
  let summary = '';
  try {
    summary = describeSpec(check.kind, JSON.parse(check.spec) as CheckSpec);
  } catch (error) {
    console.warn(JSON.stringify({ msg: 'acceptance check spec unreadable', check_id: check.id, error: String(error) }));
  }
  return {
    check_id: check.id, kind: check.kind, criterion_index: check.criterion_index, summary, status: check.last_status as RunStatus, http_status: null,
    detail: `browser result of ${check.last_run_at} kept; the sweep reruns a browser check at most every ${Math.round(deps.uiMinAgeMs / 3_600_000)} h`,
    mutants_total: 0, mutants_caught: 0, survivors: [],
  };
}

/** Runs every active check of the request and records each result; the mutation score is over the http_probe checks that passed. */
export async function runChecks(ctx: Ctx, requestId: number, trigger: 'deliver' | 'manual', deps: RunDeps = {}): Promise<RunReport> {
  requireStaff(ctx);
  const row = await requestRow(ctx.env.DB, requestId);
  const hosts = await projectHosts(ctx.env.DB, row.project_id);
  const { results: checks } = await ctx.env.DB.prepare(`${SELECT_CHECK} WHERE request_id = ? AND state = 'active' ORDER BY id`).bind(requestId).all<CheckRow>();
  const demo = checks.some((c) => c.kind === 'playwright') ? await demoOrigin(ctx.env.DB, row.project_id) : '';
  const runner = deps.ui !== undefined ? deps.ui : trigger === 'manual' && ctx.env.BROWSER ? browserUiRunner(ctx.env.BROWSER) : null;
  const ui: UiCtx = {
    runner, project: hosts, demo, target: deps.target === 'demo' ? 'demo' : 'stored', left: MAX_UI_RUNS,
    hosts: demo ? [...new Set([...hosts, new URL(demo).host.toLowerCase()])] : hosts,
  };
  const results: RunResult[] = [];
  for (const check of checks) results.push(keptUi(check, deps) ?? await runOne(ctx, check, hosts, trigger, deps, ui));
  const total = results.reduce((n, r) => n + r.mutants_total, 0);
  const caught = results.reduce((n, r) => n + r.mutants_caught, 0);
  const { unchecked, partial } = extractChecks(row.acceptance_criteria, hosts);
  return {
    request_id: requestCode(requestId), results,
    summary: {
      total: results.length, pass: results.filter((r) => r.status === 'pass').length, fail: results.filter((r) => r.status === 'fail').length,
      error: results.filter((r) => r.status === 'error').length, not_run: results.filter((r) => r.status === 'stored_not_run').length,
    },
    mutation: { total, caught, score: total > 0 ? Math.round((caught / total) * 1000) / 1000 : null },
    unchecked, partial,
  };
}

// ---------- generate and list ----------

const toDto = (row: CheckRow) => ({
  id: row.id, request_id: requestCode(row.request_id), criterion_index: row.criterion_index, criterion: row.criterion, kind: row.kind,
  summary: describeSpec(row.kind, JSON.parse(row.spec) as CheckSpec), spec: JSON.parse(row.spec) as CheckSpec,
  ...(row.script ? { script: row.script } : {}), host: row.host, state: row.state, regression: row.regression === 1,
  mutation_score: row.mutation_score, last_status: row.last_status, last_run_at: row.last_run_at,
});

/** Turns the request's acceptance criteria into stored checks. Idempotent; checks the criteria no longer produce are superseded. */
export async function generateChecks(ctx: Ctx, requestId: number) {
  requireStaff(ctx);
  const db = ctx.env.DB;
  const row = await requestRow(db, requestId);
  const hosts = await projectHosts(db, row.project_id);
  const found = extractChecks(row.acceptance_criteria, hosts);
  const at = nowIso();
  const stmts: D1PreparedStatement[] = [];
  const keys: string[] = [];
  for (const c of found.checks) {
    const key = await sha256Hex(`${c.kind}\n${JSON.stringify(c.spec)}`);
    keys.push(key);
    const script = c.kind === 'playwright' ? playwrightScript(c.spec as PlaywrightSpec, c.criterion) : '';
    stmts.push(db.prepare(
      `INSERT INTO acceptance_checks (request_id, project_id, criterion_index, criterion, kind, spec, spec_key, script, host, state, created_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?)
       ON CONFLICT (request_id, spec_key) DO UPDATE SET criterion_index = excluded.criterion_index, criterion = excluded.criterion,
         script = excluded.script, state = 'active', updated_at = excluded.updated_at`,
    ).bind(requestId, row.project_id, c.criterion_index, c.criterion, c.kind, JSON.stringify(c.spec), key, script, c.host, ctx.actor.name, at, at));
  }
  stmts.push(db.prepare(
    `UPDATE acceptance_checks SET state = 'superseded', updated_at = ? WHERE request_id = ? AND state = 'active'${keys.length ? ` AND spec_key NOT IN (${keys.map(() => '?').join(',')})` : ''}`,
  ).bind(at, requestId, ...keys));
  stmts.push(eventStmt(
    ctx, requestId, 'acceptance_checks_generated',
    `Tạo ${found.checks.length} kiểm tra tự động từ tiêu chí nghiệm thu; ${found.unchecked.length} tiêu chí chưa kiểm tự động được.`, at,
  ));
  await db.batch(stmts);
  const { results } = await db.prepare(`${SELECT_CHECK} WHERE request_id = ? AND state = 'active' ORDER BY id`).bind(requestId).all<CheckRow>();
  return { request_id: requestCode(requestId), hosts, checks: results.map(toDto), unchecked: found.unchecked, partial: found.partial };
}

/** One request's checks (with what its criteria still leave unchecked) or a project's checks (regression ones when asked). */
export async function listChecks(ctx: Ctx, args: { request?: number; project?: string; regression?: boolean; limit?: number }) {
  requireStaff(ctx);
  const db = ctx.env.DB;
  if (args.request !== undefined) {
    const row = await requestRow(db, args.request);
    const { results } = await db.prepare(`${SELECT_CHECK} WHERE request_id = ? ORDER BY state, id`).bind(args.request).all<CheckRow>();
    const found = extractChecks(row.acceptance_criteria, await projectHosts(db, row.project_id));
    return { request_id: requestCode(args.request), checks: results.map(toDto), unchecked: found.unchecked, partial: found.partial };
  }
  const project = String(args.project ?? '').trim();
  if (project === '') throw invalid('Give id (a request) or project.');
  if (!(await db.prepare('SELECT id FROM projects WHERE id = ?').bind(project).first())) throw invalid(`Unknown project: ${project}.`);
  const limit = Math.min(Math.max(Math.trunc(args.limit ?? 100), 1), 200);
  const { results } = await db.prepare(
    `${SELECT_CHECK} WHERE project_id = ? AND state = 'active'${args.regression ? ' AND regression = 1' : ''} ORDER BY request_id DESC, id LIMIT ?`,
  ).bind(project, limit).all<CheckRow>();
  return { project_id: project, checks: results.map(toDto) };
}

// ---------- deliver hook ----------

const failedLine = (r: RunResult): string => `- [${r.status}] ${r.summary}${r.detail ? ` — ${r.detail}` : ''}`;

export interface GateEvent { kind: string; detail: string }

function summaryDetail(s: RunReport['summary'], unchecked: number, score: number | null): string {
  const quality = score === null ? 'chưa chấm' : `${Math.round(score * 100)}%`;
  return `Kiểm tra tự động khi bàn giao: ${s.pass} đạt, ${s.fail} hỏng, ${s.error} lỗi, ${s.not_run} lưu chưa chạy; ${unchecked} tiêu chí chưa kiểm tự động được; chất lượng ${quality}.`;
}

/**
 * Deliver gate: runs the request's stored checks; when none are stored but the criteria yield some, they are generated first
 * (idempotent). A failing or unreachable probe stops the delivery with 409 ACCEPTANCE_CHECKS_FAILED listing each one, unless
 * the deliver carries `skip_acceptance_checks` (a reason of at least 10 characters). It never writes events itself: it returns
 * them (`acceptance_checks`, and `acceptance_checks_skipped` for a skip) for the caller to put in the deliver's own batch, so a
 * deliver that later fails records nothing. Criteria that yield no checks deliver as before, listed as unchecked in the event.
 */
export async function gateAcceptanceChecks(ctx: Ctx, requestId: number, skip: unknown, deps: RunDeps = {}): Promise<GateEvent[]> {
  const db = ctx.env.DB;
  const count = await db.prepare("SELECT COUNT(*) AS n FROM acceptance_checks WHERE request_id = ? AND state = 'active'").bind(requestId).first<{ n: number }>();
  if (!count || count.n === 0) {
    const row = await requestRow(db, requestId);
    const found = extractChecks(row.acceptance_criteria, await projectHosts(db, row.project_id));
    if (found.checks.length === 0) {
      const none = { total: 0, pass: 0, fail: 0, error: 0, not_run: 0 };
      return found.unchecked.length > 0 ? [{ kind: 'acceptance_checks', detail: summaryDetail(none, found.unchecked.length, null) }] : [];
    }
    await generateChecks(ctx, requestId);
  }
  const report = await runChecks(ctx, requestId, 'deliver', deps);
  const failed = report.results.filter((r) => r.status === 'fail' || r.status === 'error');
  const events: GateEvent[] = [{ kind: 'acceptance_checks', detail: summaryDetail(report.summary, report.unchecked.length, report.mutation.score) }];
  if (failed.length === 0) return events;
  const reason = typeof skip === 'string' ? skip.trim() : '';
  if (reason.length >= MIN_SKIP_REASON) {
    events.push({ kind: 'acceptance_checks_skipped', detail: `Bỏ qua ${failed.length} kiểm tra hỏng khi bàn giao. Lý do: ${clip(reason, 300)}\n${failed.map(failedLine).join('\n')}`.slice(0, 1800) });
    return events;
  }
  throw new AppError(
    409, 'ACCEPTANCE_CHECKS_FAILED',
    `${failed.length} kiểm tra tự động theo tiêu chí nghiệm thu không đạt, chưa bàn giao được:\n${failed.map(failedLine).join('\n')}\n` +
    'Sửa cho đạt rồi bàn giao lại. Chỉ khi kiểm tra sai thật sự mới bàn giao với skip_acceptance_checks (lý do ít nhất 10 ký tự, được ghi vào dòng thời gian).',
  );
}

/** After a delivery stood: the checks that did not fail become the project's regression suite. Logs, never throws. */
export async function markRegression(env: Env, requestId: number): Promise<number> {
  try {
    const res = await env.DB.prepare(
      "UPDATE acceptance_checks SET regression = 1, updated_at = ? WHERE request_id = ? AND state = 'active' AND last_status IN ('pass', 'stored_not_run')",
    ).bind(nowIso(), requestId).run();
    return Number(res.meta?.changes ?? 0);
  } catch (error) {
    console.error(JSON.stringify({ event: 'acceptance_regression_failed', request_id: requestId, error: String(error) }));
    return 0;
  }
}

/** The signed delivery bundle's view of the checks (last run of each); null when the request has none. */
export async function acceptanceEvidence(db: D1Database, requestId: number): Promise<Record<string, unknown> | null> {
  const { results } = await db.prepare(
    `SELECT c.id, c.kind, c.criterion_index, c.spec, c.regression, c.last_status, r.detail, r.mutants_total, r.mutants_caught
       FROM acceptance_checks c LEFT JOIN acceptance_check_runs r
         ON r.id = (SELECT MAX(id) FROM acceptance_check_runs WHERE check_id = c.id)
      WHERE c.request_id = ? AND c.state = 'active' ORDER BY c.id`,
  ).bind(requestId).all<{ id: number; kind: CheckKind; criterion_index: number; spec: string; regression: number; last_status: string; detail: string | null; mutants_total: number | null; mutants_caught: number | null }>();
  if (results.length === 0) return null;
  const total = results.reduce((n, r) => n + (r.mutants_total ?? 0), 0);
  const caught = results.reduce((n, r) => n + (r.mutants_caught ?? 0), 0);
  return {
    checks: results.map((r) => ({
      id: r.id, kind: r.kind, criterion_index: r.criterion_index, check: describeSpec(r.kind, JSON.parse(r.spec) as CheckSpec),
      status: r.last_status || 'not_run_yet', detail: r.detail ?? '', regression: r.regression === 1,
    })),
    mutation: { total, caught, score: total > 0 ? caught / total : null },
  };
}
