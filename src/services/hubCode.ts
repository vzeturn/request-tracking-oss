import type { Env } from '../env';
import { planCode, writeEdits, type CodeEdits, type CodeTask } from '../ai/codeAgent';
import { hasApiKey } from '../ai/client';
import { jobRoute, type JobKind } from '../ai/models';
import type { OpsClient } from '../ai/opsAgent';
import type { UsageRecord } from '../ai/usage';
import { requestCode } from '../shared';
import { dailyBudget, recordUsage } from './aiusage';
import { runnerConfigured, type CodeRunner, type RunnerFile } from './codeRunner';
import { relayArchive, relayMerge, relayPullRequest, relayPush, type RepoArchive } from './gitRelay';
import { DEFAULT_CODE_BUDGET, loadCodeBudget, loadJobsPerRun, type CodeBudget } from './hubCodeBudget';
import { Handoff, Pause, isPlan, workFull, type FullOutcome, type LoopState, type OnMerged } from './hubCodeFull';
import { RISKY_READING, RISKY_ROUTER_SQL, RISKY_ROW_SQL, RISKY_RULES_VI, reviewChange, reviewNote, riskyLaneOn, type ReviewVerdict } from './hubCodeRisky';
import { recordRoutingMiss } from './laneFit';
import { OPEN_LOOP_SQL, checkpointLoop, closeLoop, dropLoop, faultLoop, openLoop, parseLoop, pausedLoops, reclaimLoops, saveLoop, staleLoops, takeLoop } from './hubCodeLoops';
import { freeRows, laneHolds, lostProjectRace, type LaneHolds } from './hubCodeHolds';
import { planHint } from './hubCodeHandoff';
import { mountedPath, openWorkspace, type WorkspaceRepo } from './hubCodeRepos';
import { MAX_ROUND_TRIES, REROUTED_HANDOFF_SQL, ROUND_JOBS_SQL, TRANSIENT_FAIL_SQL, WORKSPACE_LOST, retryingRunner, transient, workspaceLost, type RetryOptions } from './hubCodeRetry';
import {
  ACTIVE_PLAN_SQL, PLAN_DUE_SQL, planFromRow, planLines, savePlan, sliceDone, sliceFailed, sliceFocus, sliceRoundKey, stopPlan, type ActivePlan,
} from './hubCodeSlices';
import { getSetting } from './settings';
import { claimForHub, easyCtx, logHubWork, releaseHub, type EasyTuning } from './hubEasyRuns';
import { addComment } from './workflow';

/**
 * The hub's code workspace (RT-1523, ADR 0163), opt-in class 'code' of the easy lane (ADR 0160). For an approved bug or
 * change the pre-review read as code work of the simple tier, in a project of hub_code_projects, the hub:
 *   archive of the default branch (gitRelay, kit token) -> job on the code runner (Fly, no token) -> model picks and
 *   edits docs files -> the runner applies the exact edits and runs `git diff --check` -> one cloud/* commit and a pull
 *   request through gitRelay -> one internal comment with the link, the diff and the cost.
 * Then it lets the request go: a session reviews the pull request, merges it per the repo's rules and delivers. The hub
 * never merges, deploys or delivers here. v1 edits documentation only (DOC_PATH); anything else is handed off.
 * Every attempt is a row of hub_code_jobs (one per request and approval round).
 * The reading: the latest pre-review (handling code, tier simple, not owner-only). A request filed already approved (by
 * the owner or an AI session) never gets a pre-review, which only reads submitted requests; for it the model router's
 * reading (RT-1526) stands in: task class docs_config and not risky. A pre-review, when there is one, always wins.
 */

type Row = Record<string, unknown>;
/** 'paused' (RT-1621): a full job saved at the end of its cron tick; the next tick continues it (hubCodeLoops.ts). */
export type CodeState = 'done' | 'handed_off' | 'skipped' | 'failed' | 'paused';

/** Wall time one job may take, and the model spend one job may reach before it hands off. */
const JOB_MS = 8 * 60_000;
const JOB_USD_CAP = 0.5;
/**
 * Full jobs (RT-1584) take their steps, minutes and spend from hub_code_budget (RT-1621, hubCodeBudget.ts), summed over
 * the cron ticks they span. The Worker's scheduled run has a wall of its own (15 minutes): ops.ts passes `deadline` = its
 * start + CRON_WALL_MS. A full job stops taking steps when less than PAUSE_MS of the tick is left, saves its loop and
 * continues in the next tick; a docs job (v1) hands off at the wall. A tick with less than MIN_TICK_MS left starts nothing.
 */
export const CRON_WALL_MS = 14 * 60_000;
const PAUSE_MS = 90_000;
const MIN_TICK_MS = 3 * 60_000;
/** Candidate rows read per tick, so a held project's requests never hide the free ones behind them (RT-1621 review, F8). */
const PICK_ROWS = 50;
const MAX_TREE = 600;
const MAX_READ = 6;
const MAX_EDITS = 20;
const MAX_NEW_CHARS = 20_000;
const CHECK_CMD = 'git diff --check';
const COMMENT_DIFF_CHARS = 2_500;

/** v1 scope: Markdown/text docs at the root or under docs/, never ADRs, agent instructions, CI or dot-directories. */
export function editablePath(path: string): boolean {
  if (!/\.(md|mdx|txt)$/i.test(path) || path.length > 300) return false;
  const parts = path.split('/');
  if (parts.some((p) => p === '' || p === '.' || p === '..' || p.startsWith('.') || p === 'node_modules')) return false;
  if (/^(CLAUDE|AGENTS|SKILL|GEMINI)\.md$/i.test(parts[parts.length - 1]!)) return false;
  if (parts.length === 1) return true;
  return parts[0] === 'docs' && parts[1] !== 'adr';
}

/**
 * RT-1584 (ADR 0165): class 'code_full' widens the lane to feature work of the simple and medium tier, with code edits.
 * RT-1624: `risky` (class 'code_risky' on top of 'code_full', hubCodeRisky.ts) also takes money, data-migration and
 * integration work: a router reading of those classes even when flagged risky, and a 'hard' pre-review that has one.
 */
const eligible = (full: boolean, risky = false): string => `r.status = 'approved' AND r.requires_imac = 0 AND r.owner_hold = 0 AND r.waiting_on = ''
  AND r.type IN (${full ? "'bug', 'change', 'feature'" : "'bug', 'change'"}) AND r.priority <> 'urgent' AND COALESCE(r.severity, '') <> 'critical'
  AND r.project_id IN (SELECT value FROM json_each(?))
  AND EXISTS (SELECT 1 FROM projects p WHERE p.id = r.project_id AND p.active = 1 AND COALESCE(p.github, '') <> '')
  AND (EXISTS (SELECT 1 FROM triage t WHERE t.id = (SELECT MAX(t2.id) FROM triage t2 WHERE t2.request_id = r.id AND t2.state = 'ok')
               AND t.handling = 'code' AND (t.tier IN (${full ? "'simple', 'medium'" : "'simple'"})${risky ? ` OR (t.tier = 'hard' AND ${RISKY_ROUTER_SQL})` : ''}) AND COALESCE(t.owner_only, 0) <> 1)
       OR (NOT EXISTS (SELECT 1 FROM triage t3 WHERE t3.request_id = r.id AND t3.state = 'ok')
           AND EXISTS (SELECT 1 FROM model_router_triage m WHERE m.request_id = r.id AND m.state = 'ok'
                       AND (CASE WHEN COALESCE(m.lane, '') = '' THEN ((m.task_class IN (${full ? "'docs_config', 'ui', 'bugfix', 'feature'" : "'docs_config'"}) AND m.risky = 0)${risky ? ` OR (${RISKY_READING})` : ''})
                            ELSE (m.lane = 'hub_code' OR (m.lane = 'hub_plan' AND ${full ? 1 : 0} = 1 AND (m.risky = 0 OR ${risky ? 1 : 0} = 1))${risky ? ` OR (m.lane = 'hub_code_risky' AND ${RISKY_READING})` : ''}) END))))
  -- RT-1624 lane fit: a router reading that sends the request to a session wins over the pre-review.
  AND NOT EXISTS (SELECT 1 FROM model_router_triage ms WHERE ms.request_id = r.id AND ms.state = 'ok' AND ms.lane = 'session')
  -- RT-1621 (ADR 0173): a hand-back the router answered with a new hub-lane reading does not end the round either.
  AND ((NOT EXISTS (SELECT 1 FROM hub_code_jobs j WHERE ${ROUND_JOBS_SQL} AND NOT ${TRANSIENT_FAIL_SQL} AND NOT ${REROUTED_HANDOFF_SQL})
         AND (SELECT COUNT(*) FROM hub_code_jobs j WHERE ${ROUND_JOBS_SQL}) < ${MAX_ROUND_TRIES})
       OR ${PLAN_DUE_SQL})`;
const isFull = (tuning: EasyTuning): boolean => tuning.classes.has('code_full');

const laneOn = (env: Env, tuning: EasyTuning): boolean =>
  (tuning.classes.has('code') || tuning.classes.has('code_full')) && tuning.codeProjects.length > 0 && runnerConfigured(env) && hasApiKey(env);

/**
 * For opsHold (through hubEasyHold): a reason to leave a fresh simple docs request to the hub, '' otherwise. RT-1621: a
 * request with an active slice plan stays with the hub between its slice jobs, however old its approval.
 */
export async function hubCodeHold(env: Env, id: number, now: number, tuning: EasyTuning): Promise<string> {
  if (!laneOn(env, tuning) || tuning.holdMinutes <= 0) return '';
  const since = new Date(now - tuning.holdMinutes * 60_000).toISOString();
  const row = await env.DB.prepare(
    `SELECT ${ACTIVE_PLAN_SQL} AS planned, ${OPEN_LOOP_SQL} AS open FROM requests r WHERE r.id = ?
       AND ((${eligible(isFull(tuning), riskyLaneOn(tuning))} AND (COALESCE(r.decided_at, '') >= ? OR ${ACTIVE_PLAN_SQL})) OR (r.status = 'approved' AND ${OPEN_LOOP_SQL}))`,
  ).bind(id, JSON.stringify(tuning.codeProjects), since).first<{ planned: number; open: number }>();
  if (!row) return '';
  if (Number(row.open)) return 'hub đang làm dở yêu cầu này trong máy chạy mã, tiếp ở lượt cron sau (RT-1621)';
  return Number(row.planned) ? 'hub đang làm kế hoạch nhiều phần trong máy chạy mã (RT-1621)' : 'hub tự sửa tài liệu trong máy chạy mã trước (RT-1523)';
}

export interface CodeRelay {
  archive(env: Env, repo: string): Promise<RepoArchive>;
  push: typeof relayPush;
  pullRequest: typeof relayPullRequest;
  merge: typeof relayMerge;
}
const REAL_RELAY: CodeRelay = { archive: relayArchive, push: relayPush, pullRequest: relayPullRequest, merge: relayMerge };

export interface HubCodeDeps {
  client: OpsClient | null; runner: CodeRunner | null; relay?: CodeRelay; clock?: () => number;
  /** RT-1621: absolute ms by which every job of this run stops (the cron's wall); none = only the job budget. */
  deadline?: number;
  /** RT-1621: slice 2 hook, called after each merge of a full job (hubCodeFull.ts HubCodeMerged). */
  onMerged?: OnMerged;
  /** RT-1621: retry of transient runner/model errors (tests pass a no-wait sleep). */
  retry?: RetryOptions;
  /** RT-1687 (ADR 0175): the Workflow instance driving this run (hubCodeDrive.ts); none = a cron tick. With an owner a
   * transient fault pauses the job at its checkpoint instead of failing it, and a retried step takes its loops back. */
  owner?: string;
}

/** RT-1687: is there anything for a run to do (a paused or lost loop, an eligible request)? The cron starts a drive only then. */
export async function hubCodeWaiting(env: Env, now: number, tuning: EasyTuning): Promise<boolean> {
  if (!laneOn(env, tuning)) return false;
  const full = isFull(tuning);
  if (full && ((await pausedLoops(env, 1)).length > 0 || (await staleLoops(env, now)).length > 0)) return true;
  const row = await env.DB.prepare(
    `SELECT r.id FROM requests r WHERE ${eligible(full, full && riskyLaneOn(tuning))} AND NOT ${OPEN_LOOP_SQL} AND (r.claimed_by = '' OR r.claim_until <= ?) LIMIT 1`,
  ).bind(JSON.stringify(tuning.codeProjects), new Date(now).toISOString()).first();
  return row !== null;
}

/** RT-1621: new jobs this run may start: `wanted`, never more than the runner has free (paused jobs hold their slot). */
async function freeSlots(runner: CodeRunner, wanted: number): Promise<number> {
  if (wanted <= 0 || !runner.capacity) return Math.max(0, wanted);
  try {
    const cap = await runner.capacity();
    return Math.max(0, Math.min(wanted, cap.max - cap.busy));
  } catch (error) {
    // The runner may be stopped (it boots on the first job call); a busy runner still answers 429 to open.
    console.warn(JSON.stringify({ event: 'hub_code_capacity_unknown', error: String(error).slice(0, 200) }));
    return wanted;
  }
}

/**
 * Cron job 'hub_code' (ops.ts): up to hub_code_jobs_per_run jobs per tick, run side by side. RT-1621: lost loops are
 * closed first, then the paused full jobs of earlier ticks continue, then new jobs take the slots left. RT-1621 review
 * (owner rule 2026-11-29): one request per project, so a project another request holds (hub job, plan or ship, a cloud
 * session or another machine's claim, hubCodeHolds.ts) is passed over, and one tick starts at most one job per project.
 */
export async function runHubCode(env: Env, now: number, tuning: EasyTuning, deps: HubCodeDeps): Promise<CodeState[]> {
  if (!laneOn(env, tuning) || !deps.client || !deps.runner) return [];
  const full = isFull(tuning);
  const risky = full && riskyLaneOn(tuning);
  const budget = full ? await loadCodeBudget(env) : DEFAULT_CODE_BUDGET;
  const live: LiveDeps = { ...deps, client: deps.client, runner: deps.runner, full, budget, risky };
  if (full) await reclaimLoops(env, deps.owner ?? '', new Date(now).toISOString());
  if (full) await sweepLost(env, now, live);
  if (!(await dailyBudget(env, 'ops', now)).ok) return [];
  if ((deps.deadline ?? Number.POSITIVE_INFINITY) - (deps.clock ?? Date.now)() < MIN_TICK_MS) return [];
  const wanted = await loadJobsPerRun(env);
  const holds = await laneHolds(env, now);
  const taken = new Set<string>();
  const resumed = full ? await resumePaused(env, now, live, wanted, holds, taken) : [];
  const slots = Math.min(wanted - resumed.length, await freeSlots(deps.runner, wanted - resumed.length));
  if (slots <= 0) return Promise.all(resumed);
  const rows = await env.DB.prepare(
    `SELECT r.id, r.project_id, r.title, r.description, r.acceptance_criteria, r.decided_at,
            (SELECT p.github FROM projects p WHERE p.id = r.project_id) AS repo,
            pl.slices AS plan_slices, pl.next_slice AS plan_next, pl.attempts AS plan_attempts, pl.state AS plan_state,
            (SELECT COUNT(*) FROM hub_code_jobs j WHERE ${ROUND_JOBS_SQL}) AS round_tries,
            ${risky ? RISKY_ROW_SQL : '0'} AS risky_work,
            mh.lane AS route_lane, mh.est_hours AS route_hours, mh.slices AS route_slices
       FROM requests r
       LEFT JOIN hub_code_plans pl ON pl.request_id = r.id AND pl.round_key = COALESCE(r.decided_at, '') AND pl.state = 'active'
       LEFT JOIN model_router_triage mh ON mh.request_id = r.id AND mh.state = 'ok'
      WHERE ${eligible(full, risky)} AND NOT ${OPEN_LOOP_SQL} AND (r.claimed_by = '' OR r.claim_until <= ?) ORDER BY r.id LIMIT ?`,
  ).bind(JSON.stringify(tuning.codeProjects), new Date(now).toISOString(), PICK_ROWS).all<Row>();
  return Promise.all([...resumed, ...freeRows(rows.results, holds, taken, slots).map((row) => runJob(env, now, row, live))]);
}

interface Job {
  env: Env; id: number; jobId: string; runId: number; repo: string; client: OpsClient; runner: CodeRunner; relay: CodeRelay;
  started: number; clock: () => number; calls: number; cost: number; task: CodeTask; full: boolean;
  budget: CodeBudget; deadline: number; roundKey: string; plan: ActivePlan | null; onMerged?: OnMerged; retry?: RetryOptions;
  /** RT-1621: active ms of earlier ticks, the archive's commit, and the loop saved by the last tick. */
  usedMs: number; baseSha: string; resume?: LoopState; owner: string;
  /** RT-1624: a risky-lane job (hubCodeRisky.ts), and the verdict of its last independent review ('' before one). */
  risky: boolean; review: string;
  /** RT-1621 (ADR 0173): the plan hint of a new job the router sized above one job ('' otherwise; a resumed loop keeps its own). */
  hint: string;
  /** RT-1626: the secondary repos mounted in this job's workspace (hubCodeRepos.openWorkspace); [] for one repo. */
  repos: WorkspaceRepo[];
}

async function spend(job: Job, usage: UsageRecord | null, model: string, kind: JobKind = 'hubCode'): Promise<void> {
  job.calls += 1;
  if (!usage) return;
  job.cost += usage.costUsd;
  await recordUsage(job.env, 'ops', usage, jobRoute(kind, model));
}

/** Active time left of a job: its own minutes less those of earlier ticks (RT-1621). */
const ownMsLeft = (job: Job): number => job.started + (job.full ? job.budget.minutes * 60_000 : JOB_MS) - job.usedMs - job.clock();
/** Wall time a runner command may take now: the job's own time, or the tick's wall when that comes first. */
const msLeft = (job: Job): number => Math.min(ownMsLeft(job), job.deadline - job.clock());

function budgetLeft(job: Job): void {
  const cap = job.full ? job.budget.usd : JOB_USD_CAP;
  if (ownMsLeft(job) <= 0) throw new Handoff(`quá thời gian một lượt (${job.full ? job.budget.minutes : JOB_MS / 60_000} phút)`);
  // A full job pauses before the wall (workFull pauseNow) and continues next tick; the docs job (v1) hands off.
  if (!job.full && job.deadline - job.clock() <= 0) throw new Handoff('hết thời gian của lượt cron');
  if (job.cost > cap) throw new Handoff(`chi phí AI vượt trần một lượt (${cap} USD)`);
}

async function endJob(env: Env, runId: number, state: CodeState, reason: string, fields: Partial<Record<'branch' | 'pr_url' | 'files', string>> & { calls?: number; cost?: number } = {}): Promise<void> {
  await env.DB.prepare(
    `UPDATE hub_code_jobs SET state = ?, reason = ?, branch = COALESCE(?, branch), pr_url = COALESCE(?, pr_url), files = COALESCE(?, files),
            calls = COALESCE(?, calls), cost_usd = COALESCE(?, cost_usd), finished_at = ? WHERE id = ?`,
  ).bind(state, reason.slice(0, 300), fields.branch ?? null, fields.pr_url ?? null, fields.files ?? null, fields.calls ?? null,
    fields.cost ?? null, new Date().toISOString(), runId).run();
  console.info(JSON.stringify({ event: 'hub_code_job', run: runId, state, reason: reason.slice(0, 200) }));
}

async function note(env: Env, id: number, body: string): Promise<void> {
  try {
    await addComment(easyCtx(env), id, { body: body.slice(0, 5_000), internal: true });
  } catch (error) {
    console.error(JSON.stringify({ event: 'hub_code_note_failed', request: requestCode(id), error: String(error).slice(0, 300) }));
  }
}

interface LiveDeps extends HubCodeDeps { client: OpsClient; runner: CodeRunner; full?: boolean; budget?: CodeBudget; risky?: boolean }

async function runJob(env: Env, now: number, row: Row, deps: LiveDeps): Promise<CodeState> {
  const id = Number(row.id);
  const repo = String(row.repo ?? '');
  const at = new Date(now).toISOString();
  const plan = deps.full ? planFromRow(row) : null;
  const tries = Number(row.round_tries ?? 0);
  const roundKey = plan ? sliceRoundKey(plan.roundKey, plan.next, plan.attempts) : `${String(row.decided_at ?? '')}${tries > 0 ? `/r${tries}` : ''}`;
  const inserted = await env.DB.prepare(
    "INSERT INTO hub_code_jobs (request_id, round_key, repo, state, created_at) VALUES (?, ?, ?, 'running', ?) ON CONFLICT (request_id, round_key) DO NOTHING",
  ).bind(id, roundKey, repo, at).run();
  if (!inserted.meta.changes) return 'skipped';
  const runId = Number(inserted.meta.last_row_id);
  if (!(await claimForHub(env, id, now))) {
    await endJob(env, runId, 'skipped', 'claimed by someone else');
    return 'skipped';
  }
  // RT-1687: two runs at once (a drive and the cron, two drives) may each pick a request of one project; the later row yields.
  if (await lostProjectRace(env, runId, id, String(row.project_id))) {
    await env.DB.prepare('DELETE FROM hub_code_jobs WHERE id = ?').bind(runId).run();
    await releaseHub(env, id);
    return 'skipped';
  }
  const job = newJob(env, row, deps, { runId, roundKey, plan, jobId: `${requestCode(id).toLowerCase()}-${now.toString(36)}` });
  let opened = false;
  return guarded(job, () => opened, async () => {
    // RT-1626: the main checkout and, for a full job, each secondary repo of the project; archives retried on a drop.
    let ws: Awaited<ReturnType<typeof openWorkspace>>;
    try {
      ws = await openWorkspace({
        env, runner: job.runner, archive: (e, r) => job.relay.archive(e, r), jobId: job.jobId, repo, projectId: String(row.project_id),
        retry: job.retry, withExtras: job.full, onOpened: () => { opened = true; },
      });
    } catch (error) {
      // A busy runner is not this request's fault: the round is given back for the next tick.
      if (!opened && /: 429 /.test(String(error))) {
        await env.DB.prepare('DELETE FROM hub_code_jobs WHERE id = ?').bind(runId).run();
        return 'skipped';
      }
      throw error;
    }
    job.baseSha = ws.sha;
    job.repos = ws.repos;
    if (ws.skipped.length) job.task.description += `\n\n[Hub] Repo phụ ${ws.skipped.join(', ')} không mở được cho lần chạy này (quá lớn hoặc đường truyền ngắt): chỉ làm phần nằm trong repo đã mở; phần cần repo phụ thì ghi rõ trong kết quả, không đoán.`;
    if (job.full) await openLoop(env, runId, id, job.jobId, ws.sha, new Date(job.clock()).toISOString(), job.owner);
    return job.full ? workFullJob(job, String(row.project_id)) : work(job, ws.sha, String(row.project_id));
  });
}

function newJob(env: Env, row: Row, deps: LiveDeps, at: { runId: number; roundKey: string; plan: ActivePlan | null; jobId: string }): Job {
  const clock = deps.clock ?? Date.now;
  const id = Number(row.id);
  return {
    env, id, runId: at.runId, repo: String(row.repo ?? ''), client: deps.client, runner: retryingRunner(deps.runner, deps.retry), relay: deps.relay ?? REAL_RELAY,
    clock, started: clock(), jobId: at.jobId, calls: 0, cost: 0, full: deps.full === true,
    budget: deps.budget ?? DEFAULT_CODE_BUDGET, deadline: deps.deadline ?? Number.POSITIVE_INFINITY, roundKey: at.roundKey, plan: at.plan,
    onMerged: deps.onMerged, retry: deps.retry, usedMs: 0, baseSha: '', owner: deps.owner ?? '',
    risky: deps.risky === true && Number(row.risky_work ?? 0) === 1, review: '',
    hint: deps.full === true && !at.plan ? planHint(row.route_lane, row.route_hours, row.route_slices) : '', repos: [],
    task: { code: requestCode(id), title: String(row.title ?? ''), description: String(row.description ?? ''), criteria: String(row.acceptance_criteria ?? '') },
  };
}

/** RT-1621: a job of a loop row (hubCodeLoops.ts LOOP_SELECT), with the totals of its earlier ticks. */
function loopJob(env: Env, row: Row, deps: LiveDeps): Job {
  const job = newJob(env, row, { ...deps, full: true }, { runId: Number(row.run_id), roundKey: String(row.round_key ?? ''), plan: planFromRow(row), jobId: String(row.runner_job) });
  return { ...job, calls: Number(row.calls) || 0, cost: Number(row.cost_usd) || 0, usedMs: Number(row.used_ms) || 0, baseSha: String(row.base_sha ?? '') };
}

/** One attempt's end, shared by new and resumed jobs: release on success, a note and the plan's retry on failure, the
 * loop saved and the runner workspace kept on a pause (RT-1621), else the loop closed and the workspace closed. */
async function guarded(job: Job, isOpen: () => boolean, body: () => Promise<CodeState>): Promise<CodeState> {
  let paused = false;
  try {
    const state = await body();
    await releaseHub(job.env, job.id);
    return state;
  } catch (error) {
    if (error instanceof Pause) {
      paused = true;
      await pauseJob(job, `paused at step ${error.step}`);
      return 'paused';
    }
    // RT-1687 (ADR 0175): under a drive a transient fault costs one step, not the job: it waits at its checkpoint.
    if (job.full && job.owner && transient(error) && await faultLoop(job.env, job.runId, new Date(job.clock()).toISOString())) {
      paused = true;
      await pauseJob(job, `retry after: ${String(error).slice(0, 200)}`);
      return 'paused';
    }
    return failJob(job, error);
  } finally {
    if (!paused) {
      if (job.full) {
        await closeLoop(job.env, job.runId, new Date(job.clock()).toISOString())
          .catch((error: unknown) => console.error(JSON.stringify({ event: 'hub_code_loop_close_failed', run: job.runId, error: String(error).slice(0, 200) })));
      }
      if (isOpen()) await job.runner.close(job.jobId).catch((error: unknown) => console.warn(JSON.stringify({ event: 'hub_code_close_failed', job: job.jobId, error: String(error).slice(0, 200) })));
    }
  }
}

async function failJob(job: Job, error: unknown): Promise<CodeState> {
  const { env, id, plan } = job;
  const handoff = error instanceof Handoff;
  const reason = handoff ? error.message : workspaceLost(error) ? `${WORKSPACE_LOST}: ${String(error).slice(0, 200)}` : String(error).slice(0, 300);
  if (!handoff) console.error(JSON.stringify({ event: 'hub_code_failed', request: job.task.code, error: reason }));
  if (plan) {
    // RT-1621: a failed slice is tried once more in a later run; a second failure or a policy stop ends the plan.
    const next = await sliceFailed(env, id, plan, handoff && error.policy, reason, new Date(job.clock()).toISOString());
    const part = `phần ${plan.next + 1}/${plan.slices.length}`;
    await note(env, id, next === 'retry'
      ? `Hub chưa xong ${part} của kế hoạch (RT-1621): ${reason}. Hub thử lại phần này ở lượt sau (lần ${plan.attempts + 2}/2).`
      : `Hub dừng kế hoạch nhiều phần ở ${part} (RT-1621): ${reason}. Các phần trước đã merge; để phiên dự án làm tiếp như thường.`);
  } else {
    await note(env, id, handoff
      ? `Hub không tự sửa yêu cầu này trong máy chạy mã (RT-1523): ${reason}. Để phiên dự án làm như thường.`
      : `Hub thử tự sửa trong máy chạy mã nhưng lỗi (${reason}). Để phiên dự án làm như thường.`);
  }
  // RT-1624 lane fit: a hand-back means the route was wrong; the router reads the request again without this lane.
  if (handoff) {
    const lane = plan ? 'hub_plan' : job.risky ? 'hub_code_risky' : 'hub_code';
    await recordRoutingMiss(env, id, lane, reason, job.clock())
      .catch((e: unknown) => console.error(JSON.stringify({ event: 'hub_code_route_miss_failed', request: job.task.code, error: String(e).slice(0, 200) })));
  }
  await releaseHub(env, id);
  await endJob(env, job.runId, handoff ? 'handed_off' : 'failed', reason, { calls: job.calls, cost: job.cost });
  return handoff ? 'handed_off' : 'failed';
}

/** RT-1621: the loop is saved (workFull called save); the job stays running and keeps its claim for the next tick. */
async function pauseJob(job: Job, reason: string): Promise<void> {
  await job.env.DB.prepare('UPDATE hub_code_jobs SET reason = ?, calls = ?, cost_usd = ? WHERE id = ?')
    .bind(reason.slice(0, 300), job.calls, job.cost, job.runId).run();
  if (!(await claimForHub(job.env, job.id, job.clock()))) {
    console.warn(JSON.stringify({ event: 'hub_code_pause_claim_lost', request: job.task.code, run: job.runId }));
  }
  console.info(JSON.stringify({ event: 'hub_code_paused', request: job.task.code, run: job.runId, reason: reason.slice(0, 120), used_ms: job.usedMs + job.clock() - job.started, cost: job.cost }));
}

/**
 * RT-1621: takes the paused loops of earlier ticks (up to `wanted`) and continues them, side by side, one per project
 * and none on a project held from outside or by another request's job, plan or ship (RT-1621 review, F8). A loop
 * passed over stays paused; if it stays held past STALE_PAUSED_MS the sweep hands it off.
 */
async function resumePaused(env: Env, now: number, deps: LiveDeps, wanted: number, holds: LaneHolds, projects: Set<string>): Promise<Array<Promise<CodeState>>> {
  const started: Array<Promise<CodeState>> = [];
  for (const row of await pausedLoops(env, PICK_ROWS)) {
    if (started.length >= wanted) break;
    if (!freeRows([row], holds, projects, 1, { resume: true }).length) continue;
    // Lost to another tick: that tick works the project now, so it stays taken here.
    if (await takeLoop(env, Number(row.run_id), new Date(now).toISOString(), deps.owner ?? '')) started.push(resumeJob(env, now, row, deps));
  }
  return started;
}

async function resumeJob(env: Env, now: number, row: Row, deps: LiveDeps): Promise<CodeState> {
  const job = loopJob(env, row, deps);
  const plan = job.plan;
  const round = plan ? sliceRoundKey(plan.roundKey, plan.next, plan.attempts) : String(row.decided_at ?? '');
  const still = row.status === 'approved' && !Number(row.requires_imac) && !Number(row.owner_hold) && !String(row.waiting_on ?? '') && round === job.roundKey;
  if (!still || !(await claimForHub(env, job.id, now))) {
    // The request changed while the job waited (re-approved, held, waiting, claimed): the attempt is given back.
    console.info(JSON.stringify({ event: 'hub_code_resume_dropped', request: job.task.code, run: job.runId, still }));
    await job.runner.close(job.jobId).catch((error: unknown) => console.warn(JSON.stringify({ event: 'hub_code_close_failed', job: job.jobId, error: String(error).slice(0, 200) })));
    await dropLoop(env, job.runId);
    await releaseHub(env, job.id);
    return 'skipped';
  }
  return guarded(job, () => true, async () => {
    job.resume = parseLoop(row.loop, job.runId);
    job.risky = job.resume.risky === true;
    job.repos = job.resume.repos ?? [];
    if (job.risky && !deps.risky) throw new Handoff('làn rủi ro (code_risky) đã tắt giữa hai lượt cron (RT-1624)', true);
    console.info(JSON.stringify({ event: 'hub_code_resumed', request: job.task.code, run: job.runId, step: job.resume.step, ticks: Number(row.ticks) + 1 }));
    return workFullJob(job, String(row.project_id));
  });
}

/** RT-1621: loops no tick touched for too long (their tick died, or the lane stopped taking them) end as failed. */
async function sweepLost(env: Env, now: number, deps: LiveDeps): Promise<void> {
  for (const row of await staleLoops(env, now)) {
    const job = loopJob(env, row, deps);
    const reason = row.loop_state === 'active' ? 'lượt cron dừng giữa chừng khi job đang chạy' : 'job tạm dừng quá lâu, máy chạy có thể đã xoá chỗ làm';
    console.warn(JSON.stringify({ event: 'hub_code_loop_lost', request: job.task.code, run: job.runId, state: row.loop_state }));
    await guarded(job, () => true, async () => { throw new Error(`${reason} (RT-1621)`); });
  }
}

/** Reads the chosen files that exist and fit; a file the runner refuses is simply not offered to the model. */
async function readable(job: Job, paths: string[]): Promise<Array<{ path: string; content: string }>> {
  const files = await job.runner.read(job.jobId, paths);
  return files.filter((f): f is { path: string; content: string } => typeof f.content === 'string');
}

/** Edits the model may make: an existing file it read, an exact non-empty quote, bounded size. */
function vet(edits: CodeEdits['edits'], readSet: ReadonlySet<string>): { ok: CodeEdits['edits']; errors: string[] } {
  const ok: CodeEdits['edits'] = [];
  const errors: string[] = [];
  for (const e of edits.slice(0, MAX_EDITS)) {
    if (!readSet.has(e.path)) errors.push(`${e.path}: không phải tệp đã đọc trong danh sách được phép`);
    else if (!e.old) errors.push(`${e.path}: old rỗng (chỉ sửa tệp có sẵn)`);
    else if (e.new.length > MAX_NEW_CHARS) errors.push(`${e.path}: đoạn thay quá dài`);
    else ok.push(e);
  }
  if (edits.length > MAX_EDITS) errors.push(`quá ${MAX_EDITS} thay thế`);
  return { ok, errors };
}

async function work(job: Job, baseSha: string, projectId: string): Promise<CodeState> {
  const tree = (await job.runner.tree(job.jobId)).filter(editablePath).slice(0, MAX_TREE);
  if (tree.length === 0) throw new Handoff('kho không có tệp tài liệu nào hub được phép sửa');
  const plan = await planCode(job.client, job.env, job.task, tree);
  await spend(job, plan.usage, plan.model);
  if (!plan.value) throw new Handoff(`mô hình không trả kế hoạch đọc được (${plan.stop})`);
  if (plan.value.action === 'handoff') throw new Handoff(plan.value.reason || 'mô hình thấy việc cần phiên dự án');
  const allowed = new Set(tree);
  const wanted = [...new Set(plan.value.read)].filter((p) => allowed.has(p)).slice(0, MAX_READ);
  let files = await readable(job, wanted);
  if (files.length === 0) throw new Handoff('không đọc được tệp nào mô hình chọn');
  const readSet = new Set(files.map((f) => f.path));
  budgetLeft(job);

  let answer = await writeEdits(job.client, job.env, job.task, files);
  await spend(job, answer.usage, answer.model);
  let check = { exit: null as number | null, output: '' };
  let summary = '';
  for (let round = 0; ; round += 1) {
    if (!answer.value) throw new Handoff(`mô hình không trả thay thế đọc được (${answer.stop})`);
    if (answer.value.action === 'handoff') throw new Handoff(answer.value.reason || 'mô hình thấy việc cần phiên dự án');
    summary = answer.value.summary;
    const vetted = vet(answer.value.edits, readSet);
    const applied = vetted.ok.length ? await job.runner.edit(job.jobId, vetted.ok) : { applied: [], errors: [] };
    const errors = [...vetted.errors, ...applied.errors.map((e) => `${e.path}: ${e.error}`)];
    if (errors.length === 0 && applied.applied.length > 0) {
      const ran = await job.runner.run(job.jobId, CHECK_CMD, 60);
      check = { exit: ran.exit, output: ran.output };
      if (ran.exit === 0) break;
      errors.push(`${CHECK_CMD} không đạt (exit ${ran.exit ?? 'timeout'}):\n${ran.output.slice(-1_500)}`);
    } else if (errors.length === 0) {
      errors.push('không có thay thế nào');
    }
    if (round >= 1) throw new Handoff(`sau một lượt sửa lại vẫn lỗi: ${errors.join('; ').slice(0, 200)}`);
    budgetLeft(job);
    files = await readable(job, [...readSet]);
    answer = await writeEdits(job.client, job.env, job.task, files, { previous: answer.value, errors });
    await spend(job, answer.usage, answer.model);
  }
  budgetLeft(job);

  const changes = await job.runner.changes(job.jobId);
  const changed: RunnerFile[] = changes.files;
  if (changed.length === 0) throw new Handoff('thay thế không đổi nội dung tệp nào');
  const outside = changed.filter((f) => f.deleted || !readSet.has(f.path));
  if (outside.length > 0) throw new Handoff(`máy chạy báo thay đổi ngoài tệp đã đọc: ${outside.map((f) => f.path).join(', ').slice(0, 200)}`);

  const code = job.task.code;
  const branch = `cloud/${code.toLowerCase()}-hub-docs`;
  const subject = `docs: ${(summary || 'fix docs').replace(/^docs:\s*/i, '').slice(0, 70)} (${code})`;
  await job.relay.push(job.env, { repo: job.repo, branch, base_sha: baseSha, message: `${subject}\n\nEdited by the RT hub's code runner (RT-1523, ADR 0163).`, files: changed });
  const pr = await job.relay.pullRequest(job.env, {
    repo: job.repo, branch, title: subject,
    body: [
      `Request: ${code} — ${job.task.title}`, '',
      `Files: ${changed.map((f) => `\`${f.path}\``).join(', ')}`,
      `Check: \`${CHECK_CMD}\` passed on the runner.`, '',
      'Opened by the RT hub code runner (RT-1523, ADR 0163). A session reviews it, merges per the repo rules and delivers the request.',
      '', '🤖 Generated by the RT hub',
    ].join('\n'),
  });
  const files_ = JSON.stringify(changed.map((f) => f.path));
  await note(job.env, job.id, [
    `Hub đã tự sửa tài liệu trong máy chạy mã (RT-1523) và mở PR: ${pr.url}`,
    `Tệp: ${changed.map((f) => f.path).join(', ')}. Kiểm tra \`${CHECK_CMD}\` đạt (exit ${check.exit}). ${job.calls} lượt gọi AI, khoảng ${job.cost.toFixed(3)} USD.`,
    'Việc còn lại cho phiên dự án: xem lại PR, merge theo quy tắc repo, rồi bàn giao yêu cầu.',
    '', '```diff', changes.diff.slice(0, COMMENT_DIFF_CHARS) + (changes.diff.length > COMMENT_DIFF_CHARS || changes.truncated ? '\n… (xem đủ trong PR)' : ''), '```',
  ].join('\n'));
  await logHubWork(easyCtx(job.env), job.id, projectId, `Hub tự sửa tài liệu trong máy chạy mã, mở PR ${pr.url} (RT-1523).`);
  await endJob(job.env, job.runId, 'done', `PR ${pr.number}`, { branch, pr_url: pr.url, files: files_, calls: job.calls, cost: job.cost });
  return 'done';
}

/** RT-1584: the full job. The loop edits code and runs tests on the runner; then one cloud/* commit, a pull request and,
 * when the tests passed after the last edit and the setting allows, a merge commit through the relay. Never deploys.
 * RT-1621: the first job of a request too big for one job stores the model's slice plan instead; each later job works
 * one slice (own branch, commit, PR, merge) and moves the plan on. */
async function workFullJob(job: Job, projectId: string): Promise<CodeState> {
  const out = await workFull({
    env: job.env, client: job.client, runner: job.runner, jobId: job.jobId, task: job.task,
    spend: (usage, model) => spend(job, usage, model), budgetLeft: () => budgetLeft(job),
    steps: job.budget.steps, secondsLeft: () => msLeft(job) / 1000, retry: job.retry,
    ...(job.plan ? { focus: sliceFocus(job.plan) } : {}),
    ...(job.hint ? { hint: job.hint } : {}),
    ...(job.repos.length ? { repos: job.repos } : {}),
    // RT-1621: the loop goes on in the next cron tick instead of stopping at this one's wall.
    ...(job.resume ? { resume: job.resume } : {}),
    pauseNow: () => job.deadline - job.clock() < PAUSE_MS,
    save: (state) => saveLoop(job.env, job.runId, state, { usedMs: job.usedMs + job.clock() - job.started, calls: job.calls, cost: job.cost }, new Date(job.clock()).toISOString()),
    checkpoint: async (state) => { await checkpointLoop(job.env, job.runId, state, { usedMs: job.usedMs + job.clock() - job.started, calls: job.calls, cost: job.cost }, new Date(job.clock()).toISOString()); },
    ...(job.risky ? { risky: { rules: RISKY_RULES_VI, review: (o: FullOutcome, round: number, previous: string) => reviewRound(job, o, round, previous) } } : {}),
  });
  if (isPlan(out)) return storePlan(job, projectId, out.plan, out.steps);
  budgetLeft(job);
  return shipFull(job, job.baseSha, projectId, out);
}

/** RT-1624: one independent review of a risky job's finished change; the verdict goes on the job and, as a note, the request. */
async function reviewRound(job: Job, out: FullOutcome, round: number, previous: string): Promise<ReviewVerdict> {
  budgetLeft(job);
  const { answer, verdict } = await reviewChange({ client: job.client, env: job.env, task: job.task, retry: job.retry }, out, round, previous);
  await spend(job, answer.usage, answer.model, 'hubCode.review');
  if (!verdict) throw new Handoff(`người duyệt độc lập không trả kết quả đọc được (${answer.stop}, RT-1624)`, true);
  job.review = `review ${verdict.approve ? 'approved' : 'rejected'} r${round}`;
  console.info(JSON.stringify({ event: 'hub_code_review', request: job.task.code, run: job.runId, round, approve: verdict.approve }));
  await note(job.env, job.id, reviewNote(verdict, round, answer.model));
  return verdict;
}

async function storePlan(job: Job, projectId: string, slices: Parameters<typeof planLines>[0], steps: number): Promise<CodeState> {
  const at = new Date(job.clock()).toISOString();
  await savePlan(job.env, job.id, job.roundKey, slices, at);
  await note(job.env, job.id, [
    `Yêu cầu lớn hơn một lượt việc của hub, nên hub chia thành ${slices.length} phần (RT-1621) và sẽ làm lần lượt, mỗi phần một PR riêng (kiểm thử đạt thì merge):`,
    planLines(slices),
    '', `Lập kế hoạch: ${steps} lượt, ${job.calls} lượt gọi AI, khoảng ${job.cost.toFixed(3)} USD. Một phần lỗi hai lần, hoặc chạm chính sách, thì hub dừng và để phiên dự án làm tiếp.`,
  ].join('\n'));
  await logHubWork(easyCtx(job.env), job.id, projectId, `Hub chia yêu cầu thành ${slices.length} phần để làm lần lượt trong máy chạy mã (RT-1621).`);
  await endJob(job.env, job.runId, 'done', `plan ${slices.length} slices`, { calls: job.calls, cost: job.cost });
  return 'done';
}

async function shipFull(job: Job, baseSha: string, projectId: string, out: FullOutcome): Promise<CodeState> {
  const code = job.task.code;
  const plan = job.plan;
  const part = plan ? { index: plan.next, total: plan.slices.length } : null;
  const checks = out.checks ?? [];
  const branch = `cloud/${code.toLowerCase()}-hub${part ? `-s${part.index + 1}` : ''}`;
  const kind = [...out.changed, ...(out.extra ?? []).flatMap((m) => m.files)].every((f) => /\.(md|mdx|txt)$/i.test(f.path)) ? 'docs' : 'fix';
  const tag = part ? `${code} ${part.index + 1}/${part.total}` : code;
  const subject = `${kind}: ${out.summary.replace(/^\w+(\([^)]*\))?:\s*/, '').slice(0, 70)} (${tag})`;
  if (out.extra?.length) return shipRepos(job, baseSha, projectId, out, branch, subject);
  await job.relay.push(job.env, { repo: job.repo, branch, base_sha: baseSha, message: `${subject}\n\nEdited by the RT hub's code runner (RT-1584, ADR 0165).`, files: out.changed });
  const pr = await job.relay.pullRequest(job.env, {
    repo: job.repo, branch, title: subject,
    body: [
      `Request: ${code} — ${job.task.title}`, '',
      ...(part ? [`Slice ${part.index + 1} of ${part.total}: ${plan!.slices[part.index]!.goal}`, ''] : []),
      `Files: ${out.changed.map((f) => `\`${f.path}\``).join(', ')}`,
      `Check on the runner: \`${out.testCmd}\` passed after the last edit (${out.steps} steps).`, '',
      ...(job.risky ? [`Risky lane (RT-1624): destructive-SQL guard passed; independent review: ${job.review}.`, ''] : []),
      ...(checks.length ? ['Implemented from the documented behaviour; a real store or device must confirm (RT-1621):', ...checks.map((c) => `- ${c}`), ''] : []),
      'Opened by the RT hub code runner (RT-1584, ADR 0165).', '', '🤖 Generated by the RT hub',
    ].join('\n'),
  });
  // RT-1621: a docs-only slice of a plan passes with `git diff --check` (workFull's docs gate) and merges, so the plan goes on.
  const docsSlice = part !== null && kind === 'docs';
  const mayMerge = (out.tested || docsSlice) && (await getSetting(job.env, 'hub_code_merge')).trim().toLowerCase() !== 'off';
  let merged = '';
  if (mayMerge) {
    try {
      const done = await job.relay.merge(job.env, { repo: job.repo, number: pr.number });
      merged = done.merged ? done.sha : '';
    } catch (error) {
      console.warn(JSON.stringify({ event: 'hub_code_merge_failed', request: code, error: String(error).slice(0, 300) }));
    }
  }
  const at = new Date(job.clock()).toISOString();
  // RT-1621 (ADR 0173): kept on the job row; the hub's delivery passes them on as partner_check (hubShip.ts).
  if (checks.length) await job.env.DB.prepare('UPDATE hub_code_jobs SET checks = ? WHERE id = ?').bind(JSON.stringify(checks), job.runId).run();
  let final = true;
  let planNote = '';
  if (plan && merged) {
    final = (await sliceDone(job.env, job.id, plan, at)).finished;
    planNote = final ? `Đây là phần cuối (${part!.total}/${part!.total}) của kế hoạch: mọi phần đã merge.` : `Phần ${part!.index + 1}/${part!.total} xong; lượt sau hub làm phần ${part!.index + 2}.`;
  } else if (plan) {
    // The next slice is cut from the default branch, so it cannot start before this one is merged.
    await stopPlan(job.env, job.id, plan, `slice ${part!.index + 1} PR ${pr.number} not merged`, at);
    planNote = `Kế hoạch dừng ở phần ${part!.index + 1}/${part!.total} vì PR chưa merge; phiên dự án merge rồi làm tiếp các phần sau.`;
  }
  await logHubWork(easyCtx(job.env), job.id, projectId, `Hub tự làm trong máy chạy mã${part ? ` phần ${part.index + 1}/${part.total}` : ''}, PR ${pr.url}${merged ? ' đã merge' : ''} (${part ? 'RT-1621' : 'RT-1584'}).`);
  await endJob(job.env, job.runId, 'done', `PR ${pr.number}${merged ? ' merged' : ''}${part ? ` (slice ${part.index + 1}/${part.total})` : ''}${job.review ? `; ${job.review}` : ''}`, { branch, pr_url: pr.url, files: JSON.stringify(out.changed.map((f) => f.path)), calls: job.calls, cost: job.cost });
  // The hook runs before the note so the note says who deploys (RT-1621 review): the hub, or a session.
  const shipped = merged ? await announceMerged(job, { requestId: job.id, code, projectId, repo: job.repo, branch, prNumber: pr.number, prUrl: pr.url, mergeSha: merged, slice: part, final }) : null;
  await note(job.env, job.id, [
    `Hub đã tự làm trong máy chạy mã (${part ? `RT-1621, phần ${part.index + 1}/${part.total}` : 'RT-1584'}) và mở PR: ${pr.url}`,
    ...(job.risky ? [`Làn rủi ro (RT-1624): không có SQL phá dữ liệu; người duyệt độc lập đã duyệt (${job.review}).`] : []),
    `Tệp: ${out.changed.map((f) => f.path).join(', ')}. Kiểm thử đạt: \`${out.testCmd}\` (${out.steps} lượt, ${job.calls} lượt gọi AI, khoảng ${job.cost.toFixed(3)} USD).`,
    merged ? mergeLine(merged, shipped)
      : 'PR chưa merge (không có kiểm thử thật, merge bị tắt hoặc GitHub từ chối). Phiên dự án xem lại, merge theo quy tắc repo, rồi bàn giao.',
    ...(planNote ? [planNote] : []),
    ...(checks.length ? ['Hub làm theo hành vi đã ghi trong tài liệu; còn cần người có cửa hàng hoặc thiết bị thật xác nhận (vào phần kiểm tra của đối tác khi bàn giao, RT-1621):', ...checks.map((c) => `- ${c}`)] : []),
    '', '```diff', out.diff.slice(0, COMMENT_DIFF_CHARS) + (out.diff.length > COMMENT_DIFF_CHARS || out.truncated ? '\n… (xem đủ trong PR)' : ''), '```',
  ].join('\n'));
  return 'done';
}

/**
 * RT-1626: a change in a secondary repo: one commit and pull request per changed repo, on the same branch name, and none
 * merged. The repos depend on each other (web on backend), so a session merges and deploys them in order (backend
 * first); a merge hook here would deploy the web before its backend. A plan stops at this slice for the same reason.
 */
async function shipRepos(job: Job, baseSha: string, projectId: string, out: FullOutcome, branch: string, subject: string): Promise<CodeState> {
  const code = job.task.code;
  const plan = job.plan;
  const part = plan ? { index: plan.next, total: plan.slices.length } : null;
  const checks = out.checks ?? [];
  const targets = [
    ...(out.changed.length ? [{ repo: job.repo, sha: baseSha, files: out.changed, shown: out.changed.map((f) => f.path) }] : []),
    ...(out.extra ?? []).map((m) => ({ repo: m.repo, sha: m.sha, files: m.files, shown: m.files.map((f) => mountedPath(m.dir, f.path)) })),
  ];
  const prs: Array<{ repo: string; number: number; url: string }> = [];
  for (const t of targets) {
    await job.relay.push(job.env, { repo: t.repo, branch, base_sha: t.sha, message: `${subject}\n\nEdited by the RT hub's code runner (RT-1584, RT-1626 multi-repo).`, files: t.files });
    const pr = await job.relay.pullRequest(job.env, {
      repo: t.repo, branch, title: subject,
      body: [
        `Request: ${code} — ${job.task.title}`, '',
        ...(part ? [`Slice ${part.index + 1} of ${part.total}: ${plan!.slices[part.index]!.goal}`, ''] : []),
        `Files: ${t.files.map((f) => `\`${f.path}\``).join(', ')}`,
        `Check on the runner: \`${out.testCmd}\` passed after the last edit (${out.steps} steps).`, '',
        `One change across repos (RT-1626): ${targets.map((x) => x.repo).join(', ')} on branch \`${branch}\`. Not merged by the hub: merge the backend first, then the rest.`, '',
        ...(job.risky ? [`Risky lane (RT-1624): destructive-SQL guard passed; independent review: ${job.review}.`, ''] : []),
        ...(checks.length ? ['Implemented from the documented behaviour; a real store or device must confirm (RT-1621):', ...checks.map((c) => `- ${c}`), ''] : []),
        'Opened by the RT hub code runner (RT-1584, ADR 0165).', '', '🤖 Generated by the RT hub',
      ].join('\n'),
    });
    prs.push({ repo: t.repo, number: pr.number, url: pr.url });
  }
  const at = new Date(job.clock()).toISOString();
  if (checks.length) await job.env.DB.prepare('UPDATE hub_code_jobs SET checks = ? WHERE id = ?').bind(JSON.stringify(checks), job.runId).run();
  if (plan) await stopPlan(job.env, job.id, plan, `slice ${part!.index + 1} spans ${prs.length} repo PRs, not merged`, at);
  const list = prs.map((p) => `${p.repo}#${p.number}`).join(', ');
  await logHubWork(easyCtx(job.env), job.id, projectId, `Hub tự làm trong máy chạy mã trên ${prs.length} repo, PR ${prs.map((p) => p.url).join(', ')} (RT-1626).`);
  await endJob(job.env, job.runId, 'done', `PRs ${list} open (multi-repo, not merged)${job.review ? `; ${job.review}` : ''}`,
    { branch, pr_url: prs[0]!.url, files: JSON.stringify(targets.flatMap((t) => t.shown)), calls: job.calls, cost: job.cost });
  await note(job.env, job.id, [
    `Hub đã tự làm trong máy chạy mã (RT-1626, nhiều repo) và mở ${prs.length} PR: ${prs.map((p) => `${p.repo}: ${p.url}`).join('; ')}`,
    ...(job.risky ? [`Làn rủi ro (RT-1624): không có SQL phá dữ liệu; người duyệt độc lập đã duyệt (${job.review}).`] : []),
    `Tệp: ${targets.flatMap((t) => t.shown).join(', ')}. Kiểm thử đạt: \`${out.testCmd}\` (${out.steps} lượt, ${job.calls} lượt gọi AI, khoảng ${job.cost.toFixed(3)} USD).`,
    'Hub không merge khi thay đổi chạm repo phụ: phiên dự án xem lại, merge backend trước rồi tới repo còn lại theo quy tắc từng repo, triển khai, kiểm tra trên sản phẩm chạy rồi bàn giao.',
    ...(plan ? [`Kế hoạch dừng ở phần ${part!.index + 1}/${part!.total} cho tới khi các PR này merge; phiên dự án làm tiếp các phần sau.`] : []),
    ...(checks.length ? ['Hub làm theo hành vi đã ghi trong tài liệu; còn cần người có cửa hàng hoặc thiết bị thật xác nhận (RT-1621):', ...checks.map((c) => `- ${c}`)] : []),
    '', '```diff', out.diff.slice(0, COMMENT_DIFF_CHARS) + (out.diff.length > COMMENT_DIFF_CHARS || out.truncated ? '\n… (xem đủ trong PR)' : ''), '```',
  ].join('\n'));
  return 'done';
}

/**
 * RT-1621: the merge event for slice 2 (deploy, verify, deliver): a log line always, the hook when one is wired. The
 * hook's answer (null when none or it says nothing); 'failed' when it threw. The merge is never undone.
 */
async function announceMerged(job: Job, event: Parameters<OnMerged>[1]): Promise<string | null> {
  console.info(JSON.stringify({ event: 'hub_code_merged', request: event.code, repo: event.repo, pr: event.prNumber, sha: event.mergeSha, slice: event.slice, final: event.final }));
  if (!job.onMerged) return null;
  try {
    return (await job.onMerged(job.env, event)) ?? null;
  } catch (error) {
    console.error(JSON.stringify({ event: 'hub_code_on_merged_failed', request: event.code, error: String(error).slice(0, 300) }));
    return 'failed';
  }
}

/**
 * The merge line of the note (RT-1621 review): who deploys, from the merge hook's answer. 'later' and a live ship state
 * mean the hub deploys and delivers; 'failed' and 'skipped' send it to a session, as does no answer. Keeps the prefix
 * that hubShipPlan's mergeShaOf reads.
 */
export function mergeLine(sha: string, shipped: string | null): string {
  const head = `PR đã merge bằng merge commit ${sha.slice(0, 9)}.`;
  const session = 'phiên dự án triển khai theo cổng của repo, kiểm tra trên sản phẩm chạy rồi bàn giao.';
  if (shipped === 'later') return `${head} Hub sẽ tự triển khai và bàn giao sau khi merge phần cuối của kế hoạch (RT-1621, ADR 0168); phiên dự án không triển khai riêng phần này.`;
  if (shipped === 'queued' || shipped === 'deploying' || shipped === 'verifying' || shipped === 'delivered') {
    return `${head} Hub sẽ tự triển khai và bàn giao (RT-1621, ADR 0168): cổng của repo, kiểm tra trên sản phẩm chạy rồi bàn giao; phiên dự án không triển khai song song.`;
  }
  if (shipped === 'failed') return `${head} Hub không xếp được lượt tự triển khai (lỗi khi xếp hàng, xem nhật ký hub_ship_queue_failed): ${session}`;
  if (shipped) return `${head} Hub không tự triển khai việc này (lý do trong hub_ship_jobs): ${session}`;
  return `${head} Hub không triển khai: ${session}`;
}
