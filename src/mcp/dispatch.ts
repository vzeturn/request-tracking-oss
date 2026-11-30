import { withAccountConfig } from '../services/accountConfig';
import { autonomyPause, pausedMessage } from '../services/autonomyPause';
import { CLOUD_OFF_IDLE, cloudOff, logCloudOffSkip } from '../services/cloudOff';
import { AppError, type Env } from '../env';
import { isPaused, isReserve, modeOf } from '../services/accountModes';
import { accountOfToken, hasUrgentWork, silentNow, laneFor, limitHolds, readings } from '../services/accountLanes';
import { noteSeen } from '../services/accountSilence';
import { recordBatchStop } from '../services/batchAbandon';
import { mcpAccessOf } from '../services/cloudPass';
import { recordCanary } from '../services/accountCanary';
import { recordPreflight, recordSessionFailure } from '../services/sessionFailures';
import { recordSessionLog } from '../services/sessionLogs';
import { dispatchBatch } from '../services/batches';
import { recordHandovers } from '../services/outcomeLedger';
import { riskCaps } from '../services/projectRisk';
import { dispatchNext } from '../services/cloudDispatch';
import { dropWaiter, keepWaiting } from '../services/cloudWaiters';
import { loadTuning } from '../services/dispatchTuning';
import { HELD_WAIT_SECONDS, HOLD_MS, holdForWork } from '../services/dispatchCoordinator';
import { parseToolchain, projectToolchain } from '../services/toolchains';

/**
 * `/mcp/dispatch` (RT-0253, ADR 0045): the door of the standby cloud routine. POST with the routine's bearer
 * (CLOUD_DISPATCH_TOKEN for account 1, CLOUD_DISPATCH_TOKEN_<n> for account n) returns the next request with its brief and cloud pass, or {state: "idle"} while a watcher
 * machine runs or nothing is left. Without the secret the door is closed. A JSON body {"project_id": "..."} asks for the
 * next request of the project the session already works, so one session takes a project's requests in turn.
 * {"mode": "batch"} (RT-0362, ADR 0061) asks for a lead session's batch: up to BATCH_SIZE non-conflicting requests of one
 * project, each with its own brief and pass, plus the lead brief; "size" lowers the batch size. {"wait": true} with a
 * project_id keeps an idle session on its repo: the idle answer carries wait_seconds until it has idled WAIT_IDLE_MS.
 * With the dispatch coordinator bound (RT-0522, ADR 0097) such an idle ask is held open up to HOLD_MS: an event for the
 * project (approval, answer, incident) releases it at once and the ask is answered again, so the session takes the new
 * request within seconds; a held ask that saw nothing tells the session to ask again after HELD_WAIT_SECONDS.
 * {"toolchain": "dotnet"} (RT-0667, ADR 0108; lead.sh sends RT_TOOLCHAIN) comes from a session of a toolchain routine,
 * whose environment has only that toolchain: it is handed only requests of projects with that toolchain, in every mode;
 * asking for a project of another toolchain (project_id) it is answered idle without waiting. Empty or unknown: any project.
 */

export async function handleDispatch(rawEnv: Env, request: Request, defer: (work: Promise<unknown>) => void): Promise<Response> {
  if (request.method !== 'POST') return new Response(null, { status: 405, headers: { Allow: 'POST' } });
  const env = await withAccountConfig(rawEnv); // RT-0793
  const token = /^Bearer\s+(\S+)$/i.exec(request.headers.get('Authorization') ?? '')?.[1] ?? '';
  const account = accountOfToken(env, token);
  if (!account) {
    return Response.json({ code: 'UNAUTHENTICATED', message: 'Dispatch token invalid.' }, { status: 401 });
  }
  // RT-1332: any authenticated call proves a session of this account is alive and reached the hub (a preflight or
  // session_log report, a canary, a batch stop), so it clears the unanswered wake. Only an ask used to, and a session
  // that reported a failed preflight and ended was taken for silent and its account cooled down (no_callback).
  await noteSeen(env, account, Date.now());
  const body = (await request.json().catch(() => null)) as {
    project_id?: unknown; mode?: unknown; size?: unknown; wait?: unknown; toolchain?: unknown;
    batch_id?: unknown; stop_reason?: unknown; dirty?: unknown; dirty_note?: unknown;
    canary_id?: unknown; kind?: unknown; subject?: unknown; door?: unknown; request_code?: unknown; detail?: unknown; ok?: unknown; missing?: unknown;
    session_ref?: unknown; outcome?: unknown; signals?: unknown; summary?: unknown;
  } | null;
  // RT-0882: lead.sh tells the hub why the session ended (and whether a checkout holds unsaved changes) so a stalled batch can be diagnosed.
  if (body?.mode === 'batch_stop') {
    try {
      await recordBatchStop(env, account, Number(body.batch_id), String(body.stop_reason ?? '').trim() || 'ended without a reason',
        body.dirty === true, String(body.dirty_note ?? ''), Date.now());
    } catch (error) {
      if (error instanceof AppError) return Response.json({ code: error.code, message: error.message }, { status: error.status });
      throw error;
    }
    return Response.json({ state: 'recorded' }, { headers: { 'Cache-Control': 'no-store' } });
  }
  // RT-1165 E: a canary session reports its door/key check (names only).
  // The canary session has no pass: it asks for the doors' Access service token (as every pass carries it) to try the cloud door.
  if (body?.mode === 'canary_access') {
    return Response.json({ state: 'access', access: (await mcpAccessOf(env)) ?? null }, { headers: { 'Cache-Control': 'no-store' } });
  }
  if (body?.mode === 'canary') {
    return Response.json({ state: 'recorded', ...(await recordCanary(env, account, body)) }, { headers: { 'Cache-Control': 'no-store' } });
  }
  // RT-1165: structured reports from lead.sh (preflight) and the session: why it could not work. Names only, never a value.
  if (body?.mode === 'session_failure' || body?.mode === 'preflight') {
    try {
      if (body.mode === 'preflight') {
        await recordPreflight(env, account, body.ok === true, body.missing);
        return Response.json({ state: 'recorded' }, { headers: { 'Cache-Control': 'no-store' } });
      }
      const result = await recordSessionFailure(env, account, body);
      return Response.json({ state: 'recorded', ...result }, { headers: { 'Cache-Control': 'no-store' } });
    } catch (error) {
      if (error instanceof AppError) return Response.json({ code: error.code, message: error.message }, { status: error.status });
      throw error;
    }
  }
  // RT-1304 (ADR 0149): lead.sh posts a digest of the session's transcript (classifier denials, tool and API errors).
  if (body?.mode === 'session_log') {
    try {
      const result = await recordSessionLog(env, account, { ...body, source: 'lead' });
      return Response.json({ state: 'recorded', ...result }, { headers: { 'Cache-Control': 'no-store' } });
    } catch (error) {
      if (error instanceof AppError) return Response.json({ code: error.code, message: error.message }, { status: error.status });
      throw error;
    }
  }
  const projectId = typeof body?.project_id === 'string' && body.project_id ? body.project_id : undefined;
  const size = typeof body?.size === 'number' ? body.size : undefined;
  const toolchain = parseToolchain(body?.toolchain ?? '');
  // A toolchain the hub does not know is ignored: the session is treated as the general routine's. Logged on the first
  // ask of a run, not on every poll of a waiting session.
  if (toolchain === null && !(projectId && body?.wait === true)) {
    console.warn(JSON.stringify({ event: 'dispatch_toolchain_unknown', account, toolchain: String(body?.toolchain).slice(0, 40) }));
  }
  const ask = async (now: number): Promise<{ result: { state: string; [k: string]: unknown }; gated: boolean }> => {
    // RT-0503: the owner's pause stops all cloud work; no wait_seconds, so a waiting routine ends.
    const pause = await autonomyPause(env);
    if (pause.paused) return { result: { state: 'idle', reason: pausedMessage(pause) }, gated: true };
    // RT-1312: cloud dispatch switched off: no new work; gated, so a lead session ends after the batch it works.
    if (await cloudOff(env, now)) {
      logCloudOffSkip('dispatch_ask', { account });
      return { result: { state: 'idle', reason: CLOUD_OFF_IDLE }, gated: true };
    }
    // RT-0678: a paused account takes no new batch; the one a session is working finishes, then the session ends.
    if (await isPaused(env, account, now)) {
      const mode = await modeOf(env, account, now);
      return { result: { state: 'idle', reason: `Account ${account} is paused${mode.until ? ` until ${mode.until}` : ''}: ${mode.reason}` }, gated: true };
    }
    // RT-0678: a reserve account keeps its quota for urgent work.
    if (await isReserve(env, account, now) && !(await hasUrgentWork(env))) {
      return { result: { state: 'idle', reason: `Account ${account} is in reserve: urgent or critical work only.` }, gated: true };
    }
    // Owner 2026-11-22: an account that has not sent a measurement lately is out until it does (lead.sh pushes first).
    if (await silentNow(env, (await readings(env)).get(account) ?? null, now)) {
      return { result: { state: 'idle', reason: `Account ${account} sent no limit reading in the last hour: push one (cloud_limits_push) and ask again.` }, gated: true };
    }
    // RT-0604: an account over its usage gate gets no new work; no wait_seconds, so its running sessions end too.
    const hold = (await limitHolds(env, now)).get(account);
    if (hold) {
      const reason = `Account ${account} held at ${hold.pct}% ${hold.reason === 'weekly' ? 'weekly' : '5-hour'} usage until ${hold.until ?? 'a fresh reading'}.`;
      return { result: { state: 'idle', reason }, gated: true };
    }
    // Each Claude account works its own lane (accountLanes): organisations, or only its projects when dedicated
    // (accounts 3 and 4, RT-0659); a project_id outside a dedicated lane finds nothing and the session idles.
    const lane = { ...await laneFor(env, account, now), toolchain: toolchain || undefined };
    // RT-0667: a toolchain session asking for a project of another toolchain can never take its work: it ends at once
    // instead of waiting there (a waiter would hold that project's slot).
    const needs = projectId && toolchain ? await projectToolchain(env, projectId) : toolchain;
    if (needs !== toolchain) {
      const reason = `Project ${projectId} needs toolchain ${needs || 'general'}; this session runs ${toolchain}: end it.`;
      return { result: { state: 'idle', reason }, gated: true };
    }
    const result = body?.mode === 'batch'
      ? await dispatchBatch(env, defer, now, projectId, size, lane, account)
      : await dispatchNext(env, defer, now, projectId, lane, account);
    await recordHandovers(env, result, account, now); // RT-1043: the outcome ledger opens a row per request handed over
    return { result, gated: false };
  };
  const askedAt = Date.now();
  let { result, gated } = await ask(askedAt);
  let answer: object = result;
  if (projectId && body?.wait === true && !gated) {
    if (result.state === 'idle') {
      let wait = await keepWaiting(env, projectId, account, Date.now());
      if (wait !== null) {
        // askedAt: an event between the ask above and the park still releases it (the coordinator remembers it).
        const held = await holdForWork(env, projectId, HOLD_MS, askedAt);
        if (held === 'woken') ({ result, gated } = await ask(Date.now()));
        if (held !== 'unavailable') wait = HELD_WAIT_SECONDS;
      }
      answer = result;
      if (result.state !== 'idle') await dropWaiter(env, projectId, account);
      else if (wait !== null && !gated) answer = { ...result, wait_seconds: wait };
    } else {
      await dropWaiter(env, projectId, account);
    }
  }
  // RT-0938: lead.sh ends a session after this many batches or minutes; the hub sets it (dispatch_tuning), no script change.
  const tuning = await loadTuning(env);
  // A gated idle (pause, cloud off, reserve, usage hold, wrong toolchain) carries idle_minutes 0 so the session ends at once.
  const idleMinutes = gated ? 0 : tuning.session_idle_minutes;
  // RT-1046: a batch of an elevated-risk project ends the session sooner (fewer batches per session).
  const batchProject = (result as { state: string; project_id?: string }).state === 'batch' ? (result as { project_id?: string }).project_id : undefined;
  const caps = batchProject ? await riskCaps(env, batchProject) : null;
  const batches = caps ? Math.min(tuning.session_max_batches, caps.session_batches) : tuning.session_max_batches;
  answer = { ...answer, session_budget: { batches, minutes: tuning.session_max_minutes, idle_minutes: idleMinutes } };
  return Response.json(answer, { headers: { 'Cache-Control': 'no-store' } });
}
