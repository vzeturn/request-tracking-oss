import { publicUrl } from '../deployment';
import type { Actor, Env } from '../env';
import type { Criterion } from '../ai/acceptCheck';
import type { OpsClient } from '../ai/opsAgent';
import { requestCode } from '../shared';
import type { CodeRunner } from './codeRunner';
import { eventStmt, type Ctx } from './context';
import { redact } from './evidence';
import { relayArchive } from './gitRelay';
import { checksBlock, openChecks } from './hubCodeHandoff';
import { HUB_HOLDER, claimForHub, logHubWork, releaseHub } from './hubEasyRuns';
import {
  criteriaLines, exitOutcome, isVersionCriterion, maskSecrets, parseShipProjects, parseTestCounts, planShip, publicShaForms, shipOn,
  versionMatches, verifyLines,
  type ShipCandidate, type ShipProject, type TestCounts,
} from './hubShipPlan';
import type { ShipRunner } from './hubShipRunner';
import { runShipVerify, type ShipVerifyRun } from './hubShipVerify';
import { readVaultKit } from './kitVault';
import { loadTuning } from './dispatchTuning';
import { getSetting } from './settings';
import { act, addComment, setWaiting } from './workflow';

/**
 * RT-1621 (ADR 0168): the hub ships what it merged. After a full code job merged its pull request (ADR 0165), this cron
 * job runs the project's own repo gate on the code runner with that project's deploy token(s) for the job only, checks
 * that the running version is the merge, verifies every acceptance criterion on the running product (strong tier,
 * read-only) and delivers with numbered "where -> what seen" lines. Any other outcome is an internal comment and a
 * handoff to sessions, never a retry loop. One ship at a time; each tick moves one row one step.
 * Gate: setting hub_code_ship (off|on, on by default until hub_easy_until), opt-in hub_ship_projects, never risky work.
 * RT-1621 review: a step runs only for the tick that took the row's lease (ticks overlap), every state change is a CAS on
 * the state it left, the runner runs a gate only with no other job open, and a tick near its wall starts no gate and no
 * verify pass.
 */

export const HUB_SHIP_ACTOR: Actor = { kind: 'owner', id: 'system:hub-ship', name: 'AI hub (triển khai và bàn giao)', source: 'mcp' };
/** The merge is running: the version endpoint showed its SHA. */
export const SHIP_DEPLOYED_EVENT = 'hub_ship_deployed';
/** The ship job stopped and left the request to a session, with the reason. */
export const SHIP_HANDOFF_EVENT = 'hub_ship_handed_off';

export type ShipState = 'queued' | 'deploying' | 'verifying' | 'delivered' | 'handed_off' | 'skipped' | 'failed';
/** What the merge hook got: a ship state, 'later' (a slice before the last; the hub ships after the last), or null (not shipped by the hub). */
export type ShipQueued = ShipState | 'later' | null;

export interface ShipRelay { archive: typeof relayArchive }
export interface HubShipDeps {
  client: OpsClient | null; runner: CodeRunner | null; ship: ShipRunner | null;
  relay?: ShipRelay; kit?: (env: Env, projectId: string) => Promise<Record<string, string> | null>;
  fetcher?: typeof fetch; clock?: () => number;
  verify?: typeof runShipVerify;
  /** Absolute ms by which this cron tick ends (ops.ts: its start + CRON_WALL_MS); none = no wall. */
  deadline?: number;
}

const shipCtx = (env: Env): Ctx => ({ env, actor: HUB_SHIP_ACTOR, defer: () => undefined });
const FILES_WINDOW_MS = 7 * 24 * 3_600_000;
/** After exit 0 the new version may take a little to answer everywhere (canary promote, cache). */
const VERSION_WAIT_MS = 15 * 60_000;
/** A request a session holds for this long after the merge is the session's to ship. */
const CLAIM_WAIT_MS = 2 * 3_600_000;
/** A step holds its row this long, longer than a cron tick's wall (~15 min), so a lease lapses only when its tick died. */
const LEASE_MS = 20 * 60_000;
/** A tick with less than this left starts no gate and no verify pass (the verify pass takes minutes). */
const MIN_LEFT_MS = 3 * 60_000;
/** Active rows the picker reads to find the first one it may move. */
const PICK_ROWS = 50;
const NO_TASKS = 'Hub làm trọn trong một lượt máy chạy mã; không chia việc con.';
const NO_SCREENSHOT = 'Máy chạy mã không có trình duyệt để chụp ảnh; trang công khai được đọc bằng GET và ghi ở dòng xác minh.';

type Row = Record<string, unknown>;

/** An archive the ship will not use: its stream is cancelled; a failed cancel is only logged (nothing was sent). */
const dropBody = (body: ReadableStream<Uint8Array>): Promise<void> => body.cancel().catch((error: unknown) => {
  console.warn(JSON.stringify({ event: 'hub_ship_archive_cancel_failed', error: String(error).slice(0, 200) }));
});

interface ShipRow {
  id: number; request_id: number; code_job_id: number | null; project_id: string; repo: string; merge_sha: string; pr_url: string; started_at: string | null;
  runner_job: string; state: ShipState; created_at: string; updated_at: string; deployed_at: string | null;
  deploy_tail: string; version_seen: string; lease_until: string | null;
}

/**
 * The gate's plain environment. The runner's checkout has a synthetic 'base' commit, not the repo's history, so a gate
 * stamps the version from HUB_SHIP_SHA (git rev-parse there names the base commit); GIT_COMMIT and SOURCE_VERSION carry
 * the same SHA for gates that read those names (RT-1621 review).
 */
export const shipVars = (sha: string, code: string): Record<string, string> =>
  ({ HUB_SHIP_SHA: sha, HUB_SHIP_REQUEST: code, GIT_COMMIT: sha, SOURCE_VERSION: sha });

/** A runner answer that means "busy, try a later tick": 409 (a ship needs the runner to itself) or 429 (no free slot). */
const runnerBusyError = (error: unknown): boolean => [409, 429].includes(Number((error as { status?: number }).status));

async function candidate(env: Env, requestId: number, files: string[]): Promise<(ShipCandidate & { project_id: string; title: string }) | null> {
  const r = await env.DB.prepare(
    `SELECT r.status, r.requires_imac, r.owner_hold, r.waiting_on, r.priority, r.type, r.severity, r.title, r.description, r.project_id,
       COALESCE((SELECT m.risky FROM model_router_triage m WHERE m.request_id = r.id), 0) AS router_risky,
       (SELECT t.owner_only FROM triage t WHERE t.request_id = r.id AND t.state = 'ok' ORDER BY t.id DESC LIMIT 1) AS owner_only
     FROM requests r WHERE r.id = ?`,
  ).bind(requestId).first<Row>();
  if (!r) return null;
  return {
    status: String(r.status), requires_imac: Number(r.requires_imac ?? 0), owner_hold: Number(r.owner_hold ?? 0),
    waiting_on: String(r.waiting_on ?? ''), priority: String(r.priority ?? ''), type: String(r.type ?? ''),
    severity: r.severity === null || r.severity === undefined ? null : String(r.severity), title: String(r.title ?? ''),
    description: String(r.description ?? ''), router_risky: Number(r.router_risky ?? 0),
    owner_only: r.owner_only === null || r.owner_only === undefined ? null : Number(r.owner_only), files, project_id: String(r.project_id),
  };
}

const filesOf = (json: unknown): string[] => {
  try {
    const parsed = JSON.parse(String(json ?? '[]')) as unknown;
    return Array.isArray(parsed) ? parsed.filter((p): p is string => typeof p === 'string') : [];
  } catch (error) {
    console.warn(JSON.stringify({ event: 'hub_ship_files_unreadable', error: String(error).slice(0, 200) }));
    return [];
  }
};

/** Files the hub's code jobs changed on this request in the last week (every slice), for the risk floor and the verify pass. */
async function requestFiles(env: Env, requestId: number, now: number): Promise<{ files: string[]; jobId: number | null }> {
  const jobs = await env.DB.prepare(
    "SELECT id, files FROM hub_code_jobs WHERE request_id = ? AND state = 'done' AND created_at >= ? ORDER BY id DESC LIMIT 20",
  ).bind(requestId, new Date(now - FILES_WINDOW_MS).toISOString()).all<Row>();
  const files = [...new Set(jobs.results.flatMap((j) => filesOf(j.files)))].slice(0, 400);
  return { files, jobId: jobs.results[0] ? Number(jobs.results[0].id) : null };
}

/**
 * What slice 1's merge hook passes (a structural subset of HubCodeMerged, so this file does not import slice 1's code).
 * Wired as HubCodeDeps.onMerged through shipOnMerged (ops.ts), whose answer picks the merge note's wording.
 */
export interface ShipMerged { requestId: number; projectId: string; repo: string; prUrl: string; mergeSha: string; final: boolean }

/**
 * Queues the ship of a merge: only the last slice (final), only when shipping is on and the project opted in. A merge the
 * plan refuses gets a skipped row with why, so the audit shows every merge the hub did not ship. Never deploys here; the
 * cron job does, one step per tick. Answers null when the hub does not ship this project, 'later' for a slice before the
 * last, else the row's state (the merge note says who deploys from it).
 */
export async function queueShip(env: Env, merged: ShipMerged, now = Date.now()): Promise<ShipQueued> {
  const [setting, until, json] = await Promise.all([
    getSetting(env, 'hub_code_ship'), loadTuning(env).then((t) => t.hub_easy_until), getSetting(env, 'hub_ship_projects'),
  ]);
  const project = parseShipProjects(json).get(merged.projectId);
  if (!shipOn(setting, until, now) || !project) return null;
  if (!merged.final) return 'later';
  const sha = String(merged.mergeSha ?? '').trim().toLowerCase();
  const { files, jobId } = await requestFiles(env, merged.requestId, now);
  const row = await candidate(env, merged.requestId, files);
  const plan = !/^[0-9a-f]{7,40}$/.test(sha) ? { ok: false as const, reason: 'không đọc được SHA của merge' }
    : !row ? { ok: false as const, reason: 'không có yêu cầu này' } : planShip(row, project);
  const at = new Date(now).toISOString();
  const state: ShipState = plan.ok ? 'queued' : 'skipped';
  await env.DB.prepare(
    `INSERT INTO hub_ship_jobs (request_id, code_job_id, project_id, repo, merge_sha, pr_url, state, reason, created_at, updated_at, finished_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (request_id, merge_sha) DO NOTHING`,
  ).bind(merged.requestId, jobId, merged.projectId, String(merged.repo ?? ''), sha || `none:${at}`, String(merged.prUrl ?? '').slice(0, 300),
    state, plan.ok ? '' : plan.reason.slice(0, 300), at, at, plan.ok ? null : at).run();
  console.info(JSON.stringify({ event: 'hub_ship_queued', request: requestCode(merged.requestId), state, reason: plan.ok ? '' : plan.reason }));
  return state;
}

/**
 * HubCodeDeps.onMerged (ops.ts): queueShip that never throws. A failure is logged (hub_ship_queue_failed) and answered
 * 'failed', so the merge note tells sessions to deploy; the merge itself is never undone.
 */
export async function shipOnMerged(env: Env, merged: ShipMerged): Promise<ShipQueued> {
  try {
    return await queueShip(env, merged);
  } catch (error) {
    console.error(JSON.stringify({ event: 'hub_ship_queue_failed', request: requestCode(merged.requestId), sha: String(merged.mergeSha ?? '').slice(0, 9), error: String(error).slice(0, 300) }));
    return 'failed';
  }
}

const changed = (res: D1Result): boolean => Number(res.meta?.changes ?? 0) === 1;

/** Writes the fields only while the row is still in `from` (CAS); a state change also drops the lease. True when it wrote. */
async function write(env: Env, id: number, from: ShipState, fields: Record<string, unknown>, at: string): Promise<boolean> {
  const keys = Object.keys(fields);
  const sets = [...keys.map((k) => `${k} = ?`), ...('state' in fields ? ['lease_until = NULL'] : []), 'updated_at = ?'];
  return changed(await env.DB.prepare(`UPDATE hub_ship_jobs SET ${sets.join(', ')} WHERE id = ? AND state = ?`)
    .bind(...keys.map((k) => fields[k]), at, id, from).run());
}

/** Takes the row for one step: only while it is still in its state and no other tick holds it. The lease, or null. */
async function takeLease(env: Env, row: ShipRow, now: number): Promise<string | null> {
  const until = new Date(now + LEASE_MS).toISOString();
  const res = await env.DB.prepare('UPDATE hub_ship_jobs SET lease_until = ? WHERE id = ? AND state = ? AND (lease_until IS NULL OR lease_until <= ?)')
    .bind(until, row.id, row.state, new Date(now).toISOString()).run();
  return changed(res) ? until : null;
}

/** Gives the lease back at the end of the step (a state change already dropped it; a later tick's lease is left alone). */
async function releaseLease(env: Env, id: number, lease: string): Promise<void> {
  await env.DB.prepare('UPDATE hub_ship_jobs SET lease_until = NULL WHERE id = ? AND lease_until = ?').bind(id, lease).run();
}

class Step {
  constructor(readonly env: Env, readonly row: ShipRow, readonly project: ShipProject, readonly deps: HubShipDeps, readonly now: number) {}
  get at(): string { return new Date(this.now).toISOString(); }
  get code(): string { return requestCode(this.row.request_id); }

  /** A CAS write on the state this step holds (the lease should make a lost one impossible; it is logged, never forced). */
  private async set(fields: Record<string, unknown>): Promise<boolean> {
    const ok = await write(this.env, this.row.id, this.row.state, fields, this.at);
    if (!ok) console.warn(JSON.stringify({ event: 'hub_ship_state_lost', request: this.code, from: this.row.state, to: String(fields.state ?? this.row.state) }));
    else if (typeof fields.state === 'string') this.row.state = fields.state as ShipState;
    return ok;
  }

  /** Less than MIN_LEFT_MS of this cron tick left (deps.deadline): no gate start and no verify pass in this tick. */
  private get late(): boolean {
    return this.deps.deadline !== undefined && this.deps.deadline - (this.deps.clock?.() ?? Date.now()) < MIN_LEFT_MS;
  }

  /** Other jobs are open on the runner (its /health): a gate needs the runner to itself, so the ship waits a tick. */
  private async runnerBusy(): Promise<boolean> {
    const runner = this.deps.runner!;
    if (!runner.capacity) return false;
    try {
      return (await runner.capacity()).busy > 0;
    } catch (error) {
      // The runner may be stopped (it boots on the first call); open and start still refuse while it is busy.
      console.warn(JSON.stringify({ event: 'hub_ship_capacity_unknown', request: this.code, error: String(error).slice(0, 200) }));
      return false;
    }
  }

  /** The runner is busy or refused (409/429): nothing deployed; its job is closed, the claim goes, the row stays queued. */
  private async busy(job: string): Promise<ShipState> {
    if (job) {
      await this.deps.runner!.close(job).catch((error: unknown) =>
        console.warn(JSON.stringify({ event: 'hub_ship_close_failed', request: this.code, error: String(error).slice(0, 200) })));
      await this.set({ runner_job: '' });
      this.row.runner_job = '';
    }
    await releaseHub(this.env, this.row.request_id);
    console.info(JSON.stringify({ event: 'hub_ship_runner_busy', request: this.code, opened: Boolean(job) }));
    return 'queued';
  }

  /** Internal comment, timeline event, runner job closed, claim released, row handed_off. Never retried. */
  async handoff(reason: string, detail = ''): Promise<ShipState> {
    const env = this.env;
    const ctx = shipCtx(env);
    const body = [
      `AI hub dừng tự triển khai ${this.code} (merge ${this.row.merge_sha.slice(0, 9)}): ${reason}.`,
      detail ? `\n${detail}` : '',
      '\nViệc còn lại cho phiên dự án: triển khai theo cổng của repo, kiểm tra trên sản phẩm chạy rồi bàn giao. Hub không thử lại.',
    ].join('');
    await addComment(ctx, this.row.request_id, { body: redact(body, [], publicShaForms(this.row.merge_sha)).slice(0, 5000), internal: true });
    await eventStmt(ctx, this.row.request_id, SHIP_HANDOFF_EVENT, reason.slice(0, 300), this.at).run();
    if (this.row.runner_job && this.deps.runner) {
      await this.deps.runner.close(this.row.runner_job).catch((error: unknown) =>
        console.warn(JSON.stringify({ event: 'hub_ship_close_failed', request: this.code, error: String(error).slice(0, 200) })));
    }
    await releaseHub(env, this.row.request_id);
    await this.set({ state: 'handed_off', reason: reason.slice(0, 300), finished_at: this.at });
    console.warn(JSON.stringify({ event: 'hub_ship_handed_off', request: this.code, reason: reason.slice(0, 300) }));
    return 'handed_off';
  }

  /** The project's deploy secrets from its kit (only the names the project declares); {} when it declares none. */
  private async kit(): Promise<Record<string, string>> {
    if (!this.project.secrets.length) return {};
    const kit = (await (this.deps.kit ?? ((e, p) => readVaultKit(e, p)))(this.env, this.row.project_id)) ?? {};
    return Object.fromEntries(this.project.secrets.filter((name) => kit[name]).map((name) => [name, String(kit[name])]));
  }

  /**
   * A queued row that names a runner job: a tick died after it opened the job. A gate that started is polled (deploying),
   * never run a second time; a job with no gate is closed and the start goes on. null = go on.
   */
  private async resumeStart(): Promise<ShipState | null> {
    let status: Awaited<ReturnType<ShipRunner['status']>>;
    try { status = await this.deps.ship!.status(this.row.runner_job); } catch (error) { return this.handoff('không đọc được trạng thái triển khai', String(error).slice(0, 300)); }
    if (status) {
      await this.set({ state: 'deploying', started_at: this.row.updated_at });
      return 'deploying';
    }
    await this.deps.runner!.close(this.row.runner_job).catch((error: unknown) =>
      console.warn(JSON.stringify({ event: 'hub_ship_close_failed', request: this.code, error: String(error).slice(0, 200) })));
    await this.set({ runner_job: '' });
    this.row.runner_job = '';
    return null;
  }

  async start(): Promise<ShipState> {
    const { env, row, project, deps } = this;
    if (this.late) return 'queued';
    if (row.runner_job) {
      const resumed = await this.resumeStart();
      if (resumed) return resumed;
    }
    const fresh = await candidate(env, row.request_id, (await requestFiles(env, row.request_id, this.now)).files);
    const plan = fresh ? planShip(fresh, project) : { ok: false as const, reason: 'không có yêu cầu này' };
    if (!plan.ok) {
      await this.set({ state: 'skipped', reason: plan.reason.slice(0, 300), finished_at: this.at });
      return 'skipped';
    }
    if (!(await claimForHub(env, row.request_id, this.now))) {
      if (this.now - Date.parse(row.created_at) < CLAIM_WAIT_MS) return 'queued';
      await this.set({ state: 'skipped', reason: 'phiên khác đang giữ yêu cầu', finished_at: this.at });
      return 'skipped';
    }
    if (await this.runnerBusy()) return this.busy('');
    const relay = deps.relay ?? { archive: relayArchive };
    let archive: Awaited<ReturnType<typeof relayArchive>>;
    try { archive = await relay.archive(env, row.repo); } catch (error) { return this.handoff('không tải được mã của nhánh chính', String(error).slice(0, 300)); }
    if (!archive.sha.toLowerCase().startsWith(row.merge_sha)) {
      await dropBody(archive.body);
      return this.handoff(`nhánh chính đã sang commit khác (${archive.sha.slice(0, 9)}) sau merge, bản đó chưa ai kiểm`);
    }
    const kit = await this.kit();
    const missing = project.secrets.filter((name) => !kit[name]);
    if (missing.length) {
      await dropBody(archive.body);
      return this.handoff(`kit của dự án thiếu ${missing.join(', ')}`);
    }
    const secrets = Object.fromEntries(project.secrets.map((name) => [name, String(kit[name])]));
    const job = `ship-${row.id}-${this.now.toString(36)}`;
    try {
      await deps.runner!.open(job, archive.body);
    } catch (error) {
      if (runnerBusyError(error)) return this.busy('');
      return this.handoff('máy chạy mã không mở được bản merge', String(error).slice(0, 300));
    }
    await this.set({ runner_job: job });
    this.row.runner_job = job;
    try {
      await deps.ship!.start(job, { cmd: project.deploy, timeout_s: project.timeout_s, env: { ...shipVars(row.merge_sha, this.code), RT_URL: publicUrl(env) }, secrets });
    } catch (error) {
      if (runnerBusyError(error)) return this.busy(job);
      return this.handoff('máy chạy mã không chạy được cổng triển khai', maskSecrets(String(error), Object.values(secrets)).slice(0, 300));
    }
    await this.set({ state: 'deploying', started_at: this.at });
    console.info(JSON.stringify({ event: 'hub_ship_started', request: this.code, job, sha: row.merge_sha.slice(0, 9) }));
    return 'deploying';
  }

  async deploying(): Promise<ShipState> {
    const { env, row, project, deps } = this;
    await claimForHub(env, row.request_id, this.now);
    let status: Awaited<ReturnType<ShipRunner['status']>>;
    try { status = await deps.ship!.status(row.runner_job); } catch (error) { return this.handoff('không đọc được trạng thái triển khai', String(error).slice(0, 300)); }
    if (!status) return this.handoff('máy chạy mã mất kết quả triển khai (máy khởi động lại?)');
    if (status.state === 'running') {
      if (this.now - Date.parse(row.started_at ?? row.updated_at) > (project.timeout_s + 600) * 1000) return this.handoff('cổng triển khai chạy quá thời gian');
      return 'deploying';
    }
    // The runner already masked its output; the kit values are masked here again before anything is stored.
    const tail = maskSecrets(status.output, Object.values(await this.kit())).slice(-4000);
    await this.set({ deploy_exit: status.exit, deploy_ms: status.ms, deploy_tail: tail });
    const outcome = exitOutcome(status.exit, status.timed_out);
    if (outcome.outcome !== 'ok') return this.handoff(outcome.text, `Cuối nhật ký cổng triển khai:\n\`\`\`\n${tail.slice(-1500)}\n\`\`\``);
    await this.set({ state: 'verifying', deployed_at: this.at });
    return 'verifying';
  }

  async verifying(): Promise<ShipState> {
    const { env, row, project, deps } = this;
    await claimForHub(env, row.request_id, this.now);
    const fetcher = deps.fetcher ?? fetch;
    let body = '';
    try {
      const res = await fetcher(project.version_url, { method: 'GET', signal: AbortSignal.timeout(10_000) });
      body = (await res.text()).slice(0, 2000);
    } catch (error) {
      console.warn(JSON.stringify({ event: 'hub_ship_version_failed', request: this.code, error: String(error).slice(0, 200) }));
    }
    if (!versionMatches(body, row.merge_sha)) {
      if (this.now - Date.parse(row.deployed_at ?? row.updated_at) < VERSION_WAIT_MS) return 'verifying';
      return this.handoff(`cổng báo xong nhưng ${project.version_url} không hiện commit ${row.merge_sha.slice(0, 9)}`, `Phiên bản thấy: ${body.slice(0, 300) || '(không đọc được)'}`);
    }
    if (!row.version_seen) {
      await this.set({ version_seen: body.slice(0, 500) });
      await eventStmt(shipCtx(env), row.request_id, SHIP_DEPLOYED_EVENT, `commit ${row.merge_sha.slice(0, 9)} đang chạy (GET ${project.version_url})`, this.at).run();
    }
    if (this.late) return 'verifying';
    return this.verifyAndDeliver(body);
  }

  private async verifyAndDeliver(versionBody: string): Promise<ShipState> {
    const { env, row, project, deps } = this;
    const request = await env.DB.prepare('SELECT id, title, description, expected_behavior, acceptance_criteria, type FROM requests WHERE id = ?').bind(row.request_id).first<Row>();
    const { files } = await requestFiles(env, row.request_id, this.now);
    const counts = parseTestCounts(row.deploy_tail);
    const tests = counts ? { command: project.deploy, ...counts } : null;
    if (tests && tests.failed > 0) return this.handoff(`kiểm thử báo ${tests.failed} lỗi (${tests.command})`);
    // A criterion that only asks the version URL for the merge commit is settled by versionMatches() above, no AI call.
    const versionOnly = (criterion: string): boolean => isVersionCriterion(criterion, project.version_url, row.merge_sha);
    const versionMet = (criterion: string): Criterion => ({ criterion, status: 'met', provider: 'team', clear: true, needed: '',
      evidence: `GET ${project.version_url} -> commit ${row.merge_sha} đang chạy (hub so khớp với merge commit, không cần lượt AI)` });
    const criteria = criteriaLines(String(request?.acceptance_criteria ?? ''));
    let run: ShipVerifyRun;
    if (criteria.length && criteria.every(versionOnly)) {
      run = { verdict: { criteria: criteria.map(versionMet), overall: 'pass', missing_tools: [], summary: 'commit đang chạy khớp merge' },
        stop: 'deterministic', model: '', calls: 0, costUsd: 0, secrets: [] };
    } else {
      if (!deps.client) return this.handoff('hub không có khoá AI để kiểm tra trên sản phẩm chạy');
      try {
        run = await (deps.verify ?? runShipVerify)(env, deps.client, {
        request: { id: row.request_id, title: String(request?.title ?? ''), description: String(request?.description ?? ''),
          expected_behavior: String(request?.expected_behavior ?? ''), acceptance_criteria: String(request?.acceptance_criteria ?? '') },
        pr_url: row.pr_url, merge_sha: row.merge_sha, files, version_url: project.version_url,
          version_body: versionBody, tests, page_urls: project.pages, project_id: row.project_id,
        }, deps.fetcher ?? fetch, this.now);
      } catch (error) {
        return this.handoff('lượt AI kiểm tra trên sản phẩm chạy bị lỗi', String(error).slice(0, 300));
      }
      if (run.verdict) run.verdict = { ...run.verdict, criteria: run.verdict.criteria.map((c) => (versionOnly(c.criterion) ? versionMet(c.criterion) : c)) };
    }
    await this.set({ calls: run.calls, cost_usd: run.costUsd });
    if (!run.verdict) return this.handoff(`lượt AI kiểm tra không ra kết luận (dừng: ${run.stop})`);
    const deployLine = `Triển khai: GET ${project.version_url} -> commit ${row.merge_sha.slice(0, 9)} đang chạy, cổng \`${project.deploy}\` exit 0.`;
    const lines = verifyLines(run.verdict, deployLine);
    // The merge SHA is public here; every other 40-hex value and every run secret stays masked.
    const shown = publicShaForms(row.merge_sha);
    const verification = redact(lines.verification, run.secrets, shown);
    // RT-1621 (ADR 0173): what the code jobs implemented from the documents but only a real store or device can confirm.
    const open = checksBlock(await openChecks(env, row.request_id));
    const partnerCheck = redact([lines.partnerCheck, open].filter(Boolean).join('\n').slice(0, 5000), run.secrets, shown);
    await this.set({ verify_lines: verification, partner_check: partnerCheck });
    if (lines.blockers.length) return this.handoff('kiểm tra trên sản phẩm chạy chưa đạt hết tiêu chí', redact(lines.blockers.join('\n'), run.secrets, shown));
    return this.deliver(verification, partnerCheck, tests, row.pr_url);
  }

  private async deliver(verification: string, partnerCheck: string, tests: TestCounts & { command: string } | null, prUrl: string): Promise<ShipState> {
    const { env, row } = this;
    const ctx = shipCtx(env);
    const sha = row.merge_sha.slice(0, 9);
    const now = await env.DB.prepare('SELECT status FROM requests WHERE id = ?').bind(row.request_id).first<{ status: string }>();
    if (now?.status !== 'approved') return this.handoff(`yêu cầu đã sang trạng thái ${now?.status ?? '(mất)'} trong lúc triển khai`, `Dòng kiểm tra đã có:\n${verification}`);
    await act(ctx, row.request_id, 'start', {});
    try {
      await logHubWork(ctx, row.request_id, row.project_id, `Hub tự triển khai merge ${sha} bằng cổng của repo và kiểm tra trên sản phẩm chạy (RT-1621).`);
      await act(ctx, row.request_id, 'deliver', {
        solution: `AI hub làm trên máy chạy mã, merge PR ${prUrl || '(không rõ)'} (commit ${sha}) rồi tự triển khai bằng cổng của repo.`,
        result: `Bản có commit ${sha} đang chạy trên sản phẩm; từng tiêu chí được AI hub kiểm tra trên bản chạy (xem phần tự kiểm tra).`,
        verification, ...(partnerCheck ? { partner_check: partnerCheck } : {}),
        ...(tests ? { tests } : { no_tests_reason: 'Cổng triển khai không in tóm tắt kiểm thử đọc được; xem nhật ký cổng trong hub_ship_jobs.' }),
        no_tasks_reason: NO_TASKS, no_screenshot_reason: NO_SCREENSHOT,
      }, `hub-ship-${row.id}`);
    } catch (error) {
      // Started but not delivered: the request must not sit in progress with nobody on it.
      const reason = `bàn giao bị từ chối: ${String((error as Error).message ?? error).slice(0, 300)}`;
      await setWaiting(ctx, row.request_id, {
        waiting_on: 'scheduled', resume_at: new Date(this.now + 10 * 60_000).toISOString(),
        note: `AI hub đã triển khai ${sha} và kiểm tra trên bản chạy nhưng ${reason}. Phiên dự án bàn giao tiếp.`.slice(0, 2000),
      });
      return this.handoff(reason, `Dòng kiểm tra đã có:\n${verification}`);
    }
    await releaseHub(env, row.request_id);
    await this.set({ state: 'delivered', finished_at: this.at });
    console.info(JSON.stringify({ event: 'hub_ship_delivered', request: this.code, sha, partner_check: Boolean(partnerCheck) }));
    return 'delivered';
  }
}

interface PickRow extends ShipRow { claimed_by: string | null; claim_until: string | null }

const leased = (row: ShipRow, at: string): boolean => Boolean(row.lease_until && row.lease_until > at);

/**
 * The row this tick moves (RT-1621 review): the first active row, by step (verifying, deploying, queued) then age, that
 * no other tick holds. A queued row waits while a gate runs or starts (the runner runs one at a time) or its project has
 * a ship in flight, and is passed over while a session holds its request, so it never blocks the ships behind it; once
 * a session held it CLAIM_WAIT_MS it is skipped (the session ships it).
 */
async function pick(env: Env, now: number): Promise<{ row: ShipRow | null; skipped: ShipState[] }> {
  const at = new Date(now).toISOString();
  const rows = (await env.DB.prepare(
    `SELECT s.*, r.claimed_by, r.claim_until FROM hub_ship_jobs s LEFT JOIN requests r ON r.id = s.request_id
      WHERE s.state IN ('queued', 'deploying', 'verifying')
      ORDER BY CASE s.state WHEN 'verifying' THEN 0 WHEN 'deploying' THEN 1 ELSE 2 END, s.id LIMIT ?`,
  ).bind(PICK_ROWS).all<PickRow>()).results;
  const inFlight = rows.filter((r) => r.state !== 'queued' || leased(r, at));
  const gateBusy = inFlight.some((r) => r.state !== 'verifying');
  const skipped: ShipState[] = [];
  for (const row of rows) {
    if (leased(row, at)) continue;
    if (row.state !== 'queued') return { row, skipped };
    if (gateBusy || inFlight.some((r) => r.project_id === row.project_id)) continue;
    const held = Boolean(row.claimed_by) && row.claimed_by !== HUB_HOLDER && String(row.claim_until ?? '') > at;
    if (!held) return { row, skipped };
    if (now - Date.parse(row.created_at) >= CLAIM_WAIT_MS
      && await write(env, row.id, 'queued', { state: 'skipped', reason: 'phiên khác đang giữ yêu cầu', finished_at: at }, at)) skipped.push('skipped');
  }
  return { row: null, skipped };
}

/**
 * One cron tick: move one active ship one step (one gate at a time). Every step leaves its state in hub_ship_jobs, so a
 * gate that runs longer than a tick is polled again on the next one. Ticks overlap (cron every 5 minutes, a tick up to
 * ~15), so the step runs only for the tick that took the row's lease; the other one does nothing.
 */
export async function runHubShip(env: Env, now: number, deps: HubShipDeps): Promise<ShipState[]> {
  const [setting, until, json] = await Promise.all([
    getSetting(env, 'hub_code_ship'), loadTuning(env).then((t) => t.hub_easy_until), getSetting(env, 'hub_ship_projects'),
  ]);
  if (!shipOn(setting, until, now) || !deps.runner || !deps.ship) return [];
  const projects = parseShipProjects(json);
  if (!projects.size) return [];
  const clock = deps.clock?.() ?? now;
  const { row, skipped } = await pick(env, clock);
  if (!row) return skipped;
  const lease = await takeLease(env, row, clock);
  if (!lease) return skipped;
  const at = new Date(clock).toISOString();
  try {
    const project = projects.get(row.project_id);
    if (!project) {
      await write(env, row.id, row.state, { state: 'skipped', reason: 'dự án không còn trong hub_ship_projects', finished_at: at }, at);
      return [...skipped, 'skipped'];
    }
    const step = new Step(env, row, project, deps, clock);
    if (row.state === 'queued') return [...skipped, await step.start()];
    if (row.state === 'deploying') return [...skipped, await step.deploying()];
    return [...skipped, await step.verifying()];
  } catch (error) {
    // An unexpected error (D1, a bug): the row fails, the claim goes, the error is logged and raised to the cron runner.
    await write(env, row.id, row.state, { state: 'failed', reason: String(error).slice(0, 300), finished_at: at }, at);
    await releaseHub(env, row.request_id);
    console.error(JSON.stringify({ event: 'hub_ship_failed', request: requestCode(row.request_id), error: String(error).slice(0, 300) }));
    throw error;
  } finally {
    await releaseLease(env, row.id, lease);
  }
}
