import { refreshOutcomes } from './outcomeLedger';
import { fireRoadmapSync } from './roadmapArtifact';
import { syncImacPreference } from './imacPreference';
import { runOwnerRepings } from './ownerEscalation';
import { autonomyPause, PAUSABLE_JOBS } from './autonomyPause';
import { runWeeklyScorecard } from './dispatchScorecard';
import { evaluateExperiments } from './tuningExperiments';
import { proposeTuning } from './tuningProposer';
import { runValueSweep } from './valueModel';
import { runWeeklyReport } from './weeklyReport';
import { runGoalMeasure, runGoalPlan } from './goalRuns';
import type { Env } from '../env';
import { replan } from './schedule';
import { runCloudCost } from './cloudCost';
import { runCostRollup } from './costRollup';
import { issueDueMonthInvoice } from './invoices';
import { anthropicTriager, escalateModel } from '../ai/triager';
import { runTriage } from './triage';
import { runGithubKnowledge } from './githubKnowledge';
import { runAutoAccept } from './autoAccept';
import { runNeedsInfoSweep } from './needsInfoSweep';
import { runWaitReminders } from './waitReminder';
import { checkSlo } from './slo';
import { runProjectSlo } from './projectSlo';
import { runAiAuditIfDue } from './aiAudit';
import { checkWatcher, type Send } from './fleet';
import { checkNoIntake } from './noIntake';
import { checkSkipStreaks } from './skipEscalation';
import { checkLateWork } from './lateWork';
import { runSoakSweep } from './soakCheck';
import { recordJobFailures, runHealthCheck, type JobFailure } from './healthCheck';
import { runSignalSweep } from './signalSweep';
import { runAlertMaintenance } from './alertLifecycle';
import { runRequeueIdle } from './requeueIdle';
import { runRunbookSweep } from './runbooks';
import { runInfraReview } from './infra';
import { runOpsAgent } from './opsAgent';
import { releaseStepUpWaits } from './cloudStepUp';
import { releaseOwnerWaits } from './ownerWaits';
import { runWaitingOwnerSweep } from './waitingOwnerSweep';
import { runDecisionDigest } from './decisionDigest';
import { runHubCodeReport } from './hubCodeReport';
import { runInjectionWeekly } from './injectionSuite';
import { reconsiderHeld } from './autoApprove';
import { anthropicOpsClient } from '../ai/opsAgent';
import { anthropicBatchClient } from '../ai/batch';
import { pollBatches } from './aiBatch';
import { runModelRouter } from './modelRouterRun';
import { settleFinishedAlerts } from './ownerAlerts';
import { noticeFor } from './hubCalls';
import { runScheduledSweep } from './scheduledSweep';
import { closeStaleDecisions } from './decisions';
import { modelFor } from '../ai/models';
import { runAcceptCheck } from './acceptCheck';
import { runAcceptanceSweep } from './acceptSweep';
import { runSelfImprove } from './selfImprove';
import { IMPROVE_CLIENT } from '../ai/selfImprove';

import { fireScheduled } from './dispatchCoordinator';
import { runTrendScan } from './trendScan';
import { runVaultRotation } from './vaultRotation';
import { runKitExpiry } from './kitExpirySweep';
import { runSessionLogSweep } from './sessionLogSweep';
import { runRuntimeDrill } from './runtimeDrill';
import { finishBatchedLesson, runLessons } from './lessons';
import { runQualityReview } from './qualityReview';
import { runSelfAssess } from './selfAssess';
import { runUiReview } from './uiReview';
import { runBackupDrillWeekly } from './backupDrillWeekly';
import { runDemoScore } from './demoScoreRun';
import { runDemoFiling } from './demoUpgrade';
import { runSecurityScan } from './securityScan';
import { runCustomerGuide } from './customerGuide';
import { runBlockerLane } from './blockerLane';
import { sweepDriveKeeps } from './chatDrive';
import { runPostReleaseWatch } from './postRelease';
import { runKiroCreditReport } from './kiroCredit';
import { runHubEasy } from './hubEasy';
import { CRON_WALL_MS, hubCodeWaiting } from './hubCode';
import { driveAlive, startDrive } from './hubCodeDrive';
import { hubCodeTick } from './hubCodeTick';
import { httpRunner } from './codeRunner';
import { runHubShip } from './hubShip';
import { httpShipRunner } from './hubShipRunner';
import { loadEasyTuning } from './hubEasyRuns';
import { syncRequestVectors } from './requestVectors';

/**
 * Cron AI jobs nobody waits on start on the gateway key 3 (Kiro, prepaid credit; 2026-11-23): golden-set scores hold on
 * it (a haiku call is served by sonnet there, see gatewayStructured.ts), and key 1 only answers when the gateway cannot.
 */
const BACKGROUND_CLIENT = { timeoutMs: 300_000, maxRetries: 1, lane: 'background', gateway: true } as const;

export type { Send } from './fleet';

/**
 * Owner notices of the cron jobs (watcher silence, health, SLO, audit, infra, Vault rotation, pre-review compliance).
 * Since ADR 0116 Discord carries only decision cards, so a notice is a structured log line; since RT-0866 (ADR 0117) the
 * cron jobs send through hubCalls.noticeFor: a handling toast, or an option question on a request when the owner is called.
 */
export const logNotice: Send = async (message, call) => {
  console.log(JSON.stringify({ event: 'owner_notice', call, text: message.slice(0, 1900) }));
};

// ---------- watcher heartbeat: see fleet.ts (one per machine, ADR 0022) ----------

export { checkWatcher, watcherCheckin } from './fleet';

/** Where the scheduled digests are posted: an adapter (Discord) the composition root hands in, so services import none. */
export interface DigestChannel {
  enabled(env: Env): boolean;
  post(env: Env, text: string): Promise<void>;
}

/** Cron entry: each job logs its own failure so one cannot stop the other. */
export async function runScheduled(env: Env, digest: DigestChannel, now = Date.now()): Promise<void> {
  const decisionCardsEnabled = digest.enabled;
  const postDecisionDigest = digest.post;
  const startedMs = Date.now();
  const failures: JobFailure[] = [];
  let paused = true;
  try {
    paused = (await autonomyPause(env)).paused;
  } catch (error) {
    // Fail closed for the AI-acting jobs only; alerts and health keep running.
    console.error(JSON.stringify({ event: 'autonomy_pause_read_failed', error: String(error) }));
  }
  for (const [job, run] of [
    ['watcher_check', () => checkWatcher(env, now, noticeFor(env, 'watcher_check'))],
    // RT-1335: cloud off past a threshold and no watcher alive = no way to take work: one high alert.
    ['no_intake_check', () => checkNoIntake(env, now, noticeFor(env, 'no_intake_check'))],
    // RT-1329: a due request skipped for too many rounds in a row is escalated once.
    ['skip_streaks', () => checkSkipStreaks(env, now, noticeFor(env, 'skip_streaks'))],
    // RT-1437: due work nobody takes while cloud is off, incidents nobody starts, machine claims with no progress: one
    // high alert per new finding, and idle machine claims released once (before the standby fire, so it sees them free).
    ['late_work', () => checkLateWork(env, now)],
    // RT-1056: upgrade work of chosen projects is marked for the online iMac, and given back to the cloud when it stays quiet.
    ['imac_preference', () => syncImacPreference(env, now)],
    // RT-0864: urgent/high work waiting on the owner is re-pinged on schedule (no AI call, so not pausable).
    ['owner_repings', () => runOwnerRepings(env, now)],
    ['invoices', () => issueDueMonthInvoice(env, now)],
    // Every 8 hours the hub rolls every project's costs up itself and stores the day's 00:00 baseline (RT-0391).
    ['cost_rollup', () => runCostRollup(env, now)],
    ['cloud_cost', () => runCloudCost(env, now)],
    // RT-1688: new and changed requests get their vector for semantic search (no-op when the bindings are missing).
    ['request_vectors', () => syncRequestVectors(env)],
    // RT-0524: every closed request carries its value estimate (backfill + repair of a missed hook).
    ['request_value', () => runValueSweep(env, now)],
    ['auto_accept', () => runAutoAccept(env, now)],
    // RT-0553: a needs_info request whose answer is already there (or only the owner side could give) goes on.
    ['needs_info_sweep', () => runNeedsInfoSweep(env)],
    // RT-0879: a scheduled wait on other requests goes on once they are all finished, not at its date.
    ['scheduled_sweep', () => runScheduledSweep(env, now)],
    // RT-1531: a soak after delivery with no result by its end plus grace reopens its request (fail closed).
    ['soak_sweep', () => runSoakSweep(env, now)],
    // RT-1043: sessions that never settled their hand-over are closed in the outcome ledger, costs and rework refreshed.
    ['outcome_ledger', () => refreshOutcomes(env, now)],
    // RT-1049: closed loop. Experiments with bad metrics are put back (never paused), then the cron may propose the next knob; weekly self-assessment.
    ['tuning_eval', () => evaluateExperiments(env, now)],
    ['tuning_propose', () => proposeTuning(env, now)],
    ['dispatch_scorecard', () => runWeeklyScorecard(env, now, (text) => postDecisionDigest(env, text))],
    // RT-0862: a wait on the requester/partner older than 24 h gets one reminder per wait episode.
    ['wait_reminders', () => runWaitReminders(env, now)],
    // The hub snapshots each project's repository from GitHub hourly, before the pre-review reads it (RT-0485).
    ['github_knowledge', () => runGithubKnowledge(env, now)],
    ['triage', () => runTriage(env, now, anthropicTriager(env, undefined, true), noticeFor(env, 'triage'), anthropicTriager(env, escalateModel(env), true))],
    // RT-1526 (ADR 0164): right after the pre-review, one Haiku reading of the model and effort each open request needs.
    ['model_router', () => runModelRouter(env, now, anthropicOpsClient(env, BACKGROUND_CLIENT))],
    // Requests held under a stricter rule are decided again from their stored reading (RT-0419), no model call.
    ['reconsider_held', () => reconsiderHeld(env)],
    // Owner mode (RT-0712): a request parked only on a step-up tap goes on, its session runs the call.
    ['step_up_release', () => releaseStepUpWaits({ env, actor: { kind: 'agent', id: 'system:owner-mode', name: 'Trợ lý vận hành', source: 'mcp' }, defer: () => undefined }, now)],
    // Owner mode (RT-0712): any other wait on the owner is answered by the hub AI (recommended option, or decide by best practice).
    ['owner_wait_release', () => releaseOwnerWaits({ env, actor: { kind: 'agent', id: 'system:owner-mode', name: 'Trợ lý vận hành', source: 'mcp' }, defer: () => undefined }, now)],
    // RT-1527 (ADR 0164): what owner_wait_release left (hub acceptance questions, owner-act wording) older than 10 minutes:
    // the hub picks the option itself under owner mode, except the owner's hard-stop set, which stays and is tagged.
    ['waiting_owner_sweep', () => runWaitingOwnerSweep(env, now, { client: anthropicOpsClient(env, BACKGROUND_CLIENT) })],
    // RT-1048: one daily summary of what the AI hub decided for the owner (replaces one message per question).
    ['decision_digest', async () => (decisionCardsEnabled(env) ? runDecisionDigest(env, now, (text) => postDecisionDigest(env, text)) : 0)],
    // Right after the pre-review: a request approved since takes the console route before a watcher wakes a session.
    ['requeue_idle', () => runRequeueIdle(env, now)],
    // RT-1512: grants, quiet alerts and failed acceptance checks the hub settles itself, before the ops agent and the sessions.
    ['hub_easy', () => runHubEasy(env, now, { client: anthropicOpsClient(env, BACKGROUND_CLIENT) })],
    ['ops_agent', () => runOpsAgent(env, now, anthropicOpsClient(env))],
    // Checks fresh deliveries before auto-accept sees them on a later run (ADR 0029).
    ['accept_check', () => runAcceptCheck(env, now, anthropicOpsClient(env, BACKGROUND_CLIENT))],
    // RT-1473: delivered requests whose every line is met or owner-waived are accepted; the rest get their exact missing reason.
    ['acceptance_sweep', () => runAcceptanceSweep(env, now, { client: anthropicOpsClient(env, BACKGROUND_CLIENT) })],
    ['infra_review', () => runInfraReview(env, now, noticeFor(env, 'infra_review'))],
    // Blockers of parked work take the priority of what they hold up and call the owner when stuck (RT-0555).
    ['blocker_lane', () => runBlockerLane(env, now)],
    // After the pre-review, so a request it just classified is planned with its new priority and estimate.
    ['replan', () => replan(env, now)],
    // Every 30 minutes the hub checks itself, fixes what is safe and escalates the rest (RT-0357).
    ['health_check', () => runHealthCheck(env, now, anthropicOpsClient(env, BACKGROUND_CLIENT), noticeFor(env, 'health_check'))],
    // Each reopen, AI send-back and stall fix becomes a lesson; a pattern on 3 requests files a fix (RT-0507).
    // RT-1689 (ADR 0177): Message Batches that ended hand their answers back to the job that sent them (setting ai_batch_jobs).
    ['ai_batches', () => pollBatches(env, now, (slot) => anthropicBatchClient(env, slot), { lesson: finishBatchedLesson })],
    ['lessons', () => runLessons(env, now, anthropicOpsClient(env, BACKGROUND_CLIENT), anthropicBatchClient(env))],
    // RT-0885: after every 20 accepted requests one approved quality-review request is opened (no model call here).
    ['quality_review', () => runQualityReview(env, now)],
    // RT-1166: weekly self-assessment of how well the hub knows each active project; files cheap refresh/upgrade requests (no model call).
    ['self_assess', () => runSelfAssess(env, now)],
    // RT-1173: every Monday (Vietnam time) one approved UI review request per project with a UI, before/after images (ADR 0141).
    ['ui_review', () => runUiReview(env, now)],
    // RT-1407: a demo crawl of the week, once quiet, gets its rubric-100 scorecard; the cheap model only under the weekly cap (ADR 0152).
    ['demo_score', () => runDemoScore(env, now)],
    // RT-1407: a scored demo under file_below files one approved upgrade for its weakest dimension, UI/UX first, with pictures and leaders.
    ['demo_file', () => runDemoFiling(env, now)],
    // RT-1179: every Monday (Vietnam time) one approved request per project to refresh the customer guide and changelog (ADR 0142).
    ['customer_guide', () => runCustomerGuide(env, now)],
    // RT-1177: every Monday (Vietnam time) dependency alerts and leaked secrets of every repository are read, one request per repo by severity (no GitHub Actions).
    ['security_scan', () => runSecurityScan(env, now)],
    ['signal_sweep', () => runSignalSweep(env, now, anthropicOpsClient(env, BACKGROUND_CLIENT))],
    // RT-0728: right after the sweep has filed, alert rows of one cause fold onto one row and rows quiet for the window close.
    ['alert_maintenance', () => runAlertMaintenance(env, now)],
    // RT-1174: runbook runs whose recheck is due are rerun; the owner is told only when the recheck fails too.
    ['runbook_sweep', () => runRunbookSweep(env, (work) => { void work.catch((e: unknown) => console.error(JSON.stringify({ event: 'runbook_defer_failed', error: String(e) }))); }, now)],
    // RT-0866: owner alerts whose request finished are settled; a handled one leaves a read-once done toast.
    ['owner_alerts', () => settleFinishedAlerts(env, now)],
    ['stale_decisions', () => closeStaleDecisions(env)],
    ['slo', () => checkSlo(env, now, noticeFor(env, 'slo'))],
    // RT-1167: per-project SLO probes + weekly error budget; a spent budget holds the project's new feature work.
    ['project_slo', () => runProjectSlo(env, now)],
    // RT-0525: monthly internal audit of the AI system (ISO/IEC 42001 9.2); measurement only, so not pausable.
    ['ai_audit', () => runAiAuditIfDue(env, now, noticeFor(env, 'ai_audit'))],
    // RT-0522: once a Vietnam day, 7-day forecasts of storage, cost, certificates and error rates; a crossing files one preventive request.
    ['trend_scan', () => runTrendScan(env, now)],
    // RT-1182: once a Vietnam day the Kiro (key 3) credit used / left and its forecast; a surplus over the threshold alerts the owner (no model call).
    ['kiro_credit', () => runKiroCreditReport(env, now, noticeFor(env, 'kiro_credit'))],
    // RT-0668: once a Vietnam day, the hub's Vault AppRole secret ids are rotated before they expire (never throws).
    ['vault_rotation', () => runVaultRotation(env, now, undefined, noticeFor(env, 'vault_rotation'))],
    // RT-1083: once a Vietnam day every kit key is probed, a Fly/Cloudflare key near expiry or revoked is renewed, a dead app's token dropped; the rest files a request.
    ['kit_expiry', () => runKitExpiry(env, now)],
    // RT-1304: once a Vietnam day a session-log signal repeated past session_log_rt_threshold files one approved bug (ADR 0149).
    ['session_log_sweep', () => runSessionLogSweep(env, now)],
    // RT-1050 F: open post-release watches are checked (probes + Sentry), a regression files one incident and a rollback plan (ADR 0138).
    ['post_release_watch', () => runPostReleaseWatch(env, now)],
    // Wakes the standby cloud routine when the machines are silent and work waits (ADR 0045); through the dispatch
    // coordinator when bound, so it never races an event-driven fire (RT-0522, ADR 0097).
    ['standby_fire', () => fireScheduled(env, now)],
    // The shareable roadmap artifact without the iMac: wakes its cloud writer when a change stays unwritten (RT-0567).
    ['roadmap_artifact', () => fireRoadmapSync(env, now)],
    // Drive files a chat kept but never attached are deleted after 7 days (RT-0580, ADR 0094).
    ['chat_drive_sweep', () => sweepDriveKeeps(env, now)],
    // Weekly drill of the fallback runtime: a tiny request only a watcher machine takes (RT-0508).
    ['runtime_drill', () => runRuntimeDrill(env, now)],
    // RT-1169: weekly backup + restore drill of every project database, filed in the D1 window; an overdue drill files an urgent request.
    ['backup_drill', () => runBackupDrillWeekly(env, now)],
    // RT-1523 (ADR 0163): opt-in class 'code': one simple docs request edited on the code runner, a pull request opened
    // for a session to review. A job may take minutes, so it runs after the jobs above.
    // RT-1687 (ADR 0175): with the HUB_DRIVE Workflow bound, the cron only starts a drive when work waits and none is alive;
    // a failed start, or no binding, runs the lane in this tick as before.
    ['hub_code', async () => {
      if (await driveAlive(env, now)) return;
      if (env.HUB_DRIVE && !(await hubCodeWaiting(env, now, await loadEasyTuning(env, now)))) return;
      try {
        if ((await startDrive(env, now)) !== 'off') return;
      } catch (error) {
        console.error(JSON.stringify({ event: 'hub_code_drive_start_failed', error: String(error).slice(0, 300) }));
      }
      await hubCodeTick(env, now, startedMs + CRON_WALL_MS);
    }],
    // RT-1621 (ADR 0168): ships what the hub merged, one step per tick (deploy, version, verify, deliver).
    // RT-1621 review: hub_ship runs after hub_code in the same tick, so it gets the tick's wall (no gate start and no
    // verify pass with less than 3 minutes left).
    ['hub_ship', async () => runHubShip(env, now, { client: anthropicOpsClient(env, BACKGROUND_CLIENT), runner: httpRunner(env), ship: httpShipRunner(env), deadline: startedMs + CRON_WALL_MS })],
    // RT-1626: once a Vietnam day, yesterday's hub code jobs: done (merged / open PR), handed_off and failed by reason.
    ['hub_code_report', () => runHubCodeReport(env, now, decisionCardsEnabled(env) ? (text) => postDecisionDigest(env, text) : null)],
    // Last: the weekly call may take minutes, so it must not delay the jobs above (RT-0318).
    // RT-0515: weekly prompt-injection suite on the cheap model, a few cases per tick; a failed run is a health finding.
    ['injection_suite', () => runInjectionWeekly(env, now, { triager: anthropicTriager(env, modelFor(env, 'evals.injection'), true), ops: anthropicOpsClient(env, BACKGROUND_CLIENT) })],
    // RT-0520: goals. The daily measurement calls no model and is not pausable; it stops a goal that is reached, past its
    // deadline or out of budget. The weekly planner (pausable) proposes child requests under a hard $3/week cap.
    ['goal_measure', () => runGoalMeasure(env, now)],
    ['goal_plan', () => runGoalPlan(env, now, anthropicOpsClient(env, BACKGROUND_CLIENT))],
    // RT-0524: the weekly report (cost, value, autonomy) writes and sends itself once per ISO week.
    ['weekly_report', () => runWeeklyReport(env, now, anthropicOpsClient(env, BACKGROUND_CLIENT))],
    ['self_improve', () => runSelfImprove(env, now, anthropicOpsClient(env, IMPROVE_CLIENT), () => Date.now() - startedMs)],
  ] as const) {
    if (paused && PAUSABLE_JOBS.has(job)) continue; // RT-0503: the owner paused autonomous work
    try {
      await run();
    } catch (error) {
      console.error(JSON.stringify({ event: 'scheduled_failed', job, error: String(error), stack: error instanceof Error ? error.stack : undefined }));
      failures.push({ job, error: String(error).slice(0, 500), at: new Date(now).toISOString() });
    }
  }
  try {
    await recordJobFailures(env, failures, now);
  } catch (error) {
    console.error(JSON.stringify({ event: 'job_failures_record_failed', error: String(error) }));
  }
}
