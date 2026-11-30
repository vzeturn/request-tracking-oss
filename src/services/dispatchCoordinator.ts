import { withAccountConfig } from './accountConfig';
import type { Env } from '../env';
import { withResilientDb } from '../d1Retry';
import { capFullAccounts } from './accountCapFull';
import { capHold, capHoldText } from './capFullReason';
import { assessTargets, coolDown, fireTargets, inLane, laneFor, type LaneFilter } from './accountLanes';
import { firesFor, noteWake } from './accountSilence';
import { candidates, capSessions, FIRE_GAP_MS, fireStandby, liveSessions, wakeGate, wakeQueue, workProbe } from './cloudDispatch';
import { precheckNote, precheckWake } from './wakePrecheck';
import { loadTuning } from './dispatchTuning';
import { liveWaiters } from './cloudWaiters';
import { opsHold } from './opsAgent';
import { activeRuntime, markProbe, recordWake } from './sessionRuntime';
import { getSetting, setSetting } from './settings';
import { cloudOff, logCloudOffSkip } from './cloudOff';
import type { DispatchEvent } from './eventBus';
import { projectToolchain, routineFor, wakeFields } from './toolchains';
import { routeModels, routesOf } from './workRouting';
import { type AccountDecision, recordDecision } from './wakeDecisionLog';

/**
 * Dispatch coordinator (RT-0522, ADR 0097). One Durable Object instance (DISPATCH, name COORDINATOR_NAME) through which
 * every dispatch step runs, one at a time: the cron's standby fire and each event the queue consumer hands over
 * (approved, answered, incident). Serialising both is what keeps the event path and the cron from waking two sessions
 * for the same request; handing out the request itself is already atomic (grant claims it in D1).
 *
 * A session woken by a fire is counted by the fire's slot arithmetic only once it holds a pass, so a second full fire
 * inside the cron's FIRE_GAP_MS would wake again for the same requests. The coordinator therefore remembers which
 * requests and projects each wake was for (LAST_FIRE_KEY). Inside the gap an event of a project a recent wake was for
 * does nothing (`recent_fire`: that starting session takes the project's requests in turn, a lead its whole batch); an
 * event of any other project wakes exactly one session (`woke_one`), never a full round, and only while the account
 * and the hub have room counting the sessions still starting (`no_room`). Each single wake holds the cron's next full
 * round SINGLE_WAKE_HOLD_MS, never more than one FIRE_GAP_MS past the last full round.
 *
 * It also holds the long-poll of repo-keeping sessions: a session that asks /mcp/dispatch with {"wait": true} and gets
 * nothing parks on a hibernatable WebSocket tagged with its project; an event for that project wakes it at once, so it
 * asks again and takes the request instead of sleeping WAIT_POLL_SECONDS. Hibernated sockets cost no duration. An event
 * that finds the project's waiter between two asks (no socket parked) is remembered (MISS_PREFIX), and the waiter's next
 * park returns at once instead of holding.
 *
 * Each event is idempotent by its key (request id, event kind, transition time) in this object's storage: a queue
 * redelivery or a retry after success does nothing. The key is reserved before the step runs; a step that throws
 * deletes it so the retry runs again, and a reservation left by an evicted instance expires after RUNNING_LEASE_MS.
 */

export const COORDINATOR_NAME = 'dispatch';
/** After a single event wake the cron's next full fire waits at least this long (the woken session takes its pass). */
export const SINGLE_WAKE_HOLD_MS = 120_000;
/** A reservation older than this (the instance died mid-step) no longer blocks the event. */
export const RUNNING_LEASE_MS = 120_000;
/** Event keys are kept this long, then pruned. */
export const KEY_TTL_MS = 7 * 86_400_000;
const PRUNE_EVERY_MS = 3600_000;
/** How long one /mcp/dispatch ask is held open for a wake; lead.sh gives curl 60 s. */
export const HOLD_MS = 40_000;
/** After a held ask the session asks again almost at once, so it is nearly always held. */
export const HELD_WAIT_SECONDS = 2;
const FIRED_KEY = 'standby_fired_at';
const EVENT_PREFIX = 'ev:';
export const LAST_FIRE_KEY = 'last_fire';
const MISS_PREFIX = 'miss:';

export type StepOutcome =
  | 'gone' | 'not_ready' | 'ops_hold' | 'waiter_woken' | 'waiter_polls' | 'recent_fire' | 'project_full' | 'no_room' | 'woke_one'
  | 'below_threshold' | 'off' | 'idle' | 'fired';
export type EventOutcome = StepOutcome | 'duplicate';
export type HoldOutcome = 'woken' | 'timeout' | 'unavailable';
type FireResult = 'off' | 'idle' | 'fired';
/** wakeOne's answer: 'held' = an account could have been woken but the lane's queue is below min_queue_to_wake (RT-1044). */
export type WakeOneResult = FireResult | 'held';
/** `woken` (RT-1547): the fire adds the id of each request it actually woke a session for. */
type Fire = (env: Env, now: number, fetcher?: typeof fetch, woken?: Set<number>) => Promise<FireResult>;

interface Mark { state: 'running' | 'done'; at: number; outcome?: EventOutcome }
/** A request a recent wake was for: its project and organisation, and when. */
export interface Woken { id: number; project: string; org: string; at: number }
/** Requests recent wakes were for, and when the last full round fired (the base of the single-wake hold). */
export interface LastFire { woken: Woken[]; fullAt: number }

/** Wakes still inside the cron's gap; anything that is not a well-formed entry is dropped. */
export function recentWakes(log: LastFire | undefined, now: number): Woken[] {
  const entries = Array.isArray(log?.woken) ? log.woken : [];
  return entries.filter((w): w is Woken => !!w && typeof w === 'object' && typeof w.project === 'string' && typeof w.at === 'number' && now - w.at < FIRE_GAP_MS);
}

/** Sessions woken but not yet holding a pass, estimated as one per project a recent wake was for (of `orgs` when set). */
export function startingSessions(recent: Woken[], lane: LaneFilter): number {
  return new Set(recent.filter((w) => inLane(lane, w.org, w.project)).map((w) => w.project)).size;
}

/** The requests a round woke sessions for, with their project and organisation, as LAST_FIRE_KEY entries. */
export async function wokenRequests(env: Env, ids: number[], now: number): Promise<Woken[]> {
  if (ids.length === 0) return [];
  const { results } = await env.DB.prepare(
    'SELECT r.id, r.project_id, p.org FROM requests r JOIN projects p ON p.id = r.project_id WHERE r.id IN (SELECT value FROM json_each(?))',
  ).bind(JSON.stringify(ids)).all<{ id: number; project_id: string; org: string }>();
  return results.map((row) => ({ id: row.id, project: row.project_id, org: row.org, at: now }));
}

export const coordinatorStub = (namespace: DurableObjectNamespace): DurableObjectStub =>
  namespace.get(namespace.idFromName(COORDINATOR_NAME));

export const eventKey = (event: DispatchEvent): string => `${event.request_id}:${event.kind}:${event.at}`;
const tagOf = (project: string): string => `p:${project}`;

/** What an event still needs after the checks: a session for this request of this project. */
export interface NeedsSession { requestId: number; projectId: string; org: string; busy: number }

/**
 * The checks of the dispatch step for one event. The request must still be one the cloud may take now (the cron's own
 * candidate query); a project with a waiting session gets that session woken. Otherwise the event needs a session.
 */
export async function dispatchStep(env: Env, requestId: number, now: number, wake: (project: string) => Promise<number>): Promise<StepOutcome | NeedsSession> {
  const row = await env.DB.prepare('SELECT r.project_id, p.org FROM requests r JOIN projects p ON p.id = r.project_id WHERE r.id = ?')
    .bind(requestId).first<{ project_id: string; org: string }>();
  if (!row) return 'gone';
  const candidate = (await candidates(env, now, row.project_id)).find((c) => c.id === requestId);
  if (!candidate) return 'not_ready'; // taken already, not due, closed, iMac-only or no repo: nothing to hand out
  if (candidate.status === 'approved' && await opsHold(env, requestId, now)) return 'ops_hold'; // the ops agent tries first
  const waiters = (await liveWaiters(env, now)).filter((w) => w.project_id === row.project_id);
  if (waiters.length > 0) return (await wake(row.project_id)) > 0 ? 'waiter_woken' : 'waiter_polls';
  return { requestId, projectId: row.project_id, org: row.org, busy: candidate.busy };
}

/**
 * Wakes exactly one cloud session, of an account whose lane holds the organisation: the event's own wake inside the
 * cron's gap. Same runtime, health and cool-down bookkeeping as the standby fire, and the same caps: an account is
 * skipped when its live sessions plus the ones still starting (`recent`) fill its plan's sessions, or when its fires
 * are held (firesFor 0, a silent account); nothing is woken when every account's sessions together are full. The
 * account's routine for the project's toolchain is woken, its general routine when it has none (RT-0667).
 */
export const SINGLE_WAKE_GAP_MS = 15 * 60_000;

async function tooSoonForSingle(env: Env, project: string, now: number): Promise<boolean> {
  const last = Number(await getSetting(env, `wake_last_${project}`) ?? 0);
  if (!last || now - last >= SINGLE_WAKE_GAP_MS) return false;
  const waiting = await candidates(env, now, project);
  return waiting.length <= 1;
}

/** What one event wake saw, for the wake decision log (RT-1044). */
interface WakeTrace { accounts: Map<string, AccountDecision>; queue: number; urgent: number; unblocker: number; reason: string }

export async function wakeOne(
  rawEnv: Env, now: number, org: string, recent: Woken[] = [], fetcher?: typeof fetch, project = '', requestId?: number,
): Promise<WakeOneResult> {
  const env = await withAccountConfig(rawEnv); // RT-0793
  const trace: WakeTrace = { accounts: new Map(), queue: 0, urgent: 0, unblocker: 0, reason: '' };
  let outcome = 'failed';
  try {
    const result = await wakeOneTraced(env, now, org, recent, fetcher, project, requestId, trace);
    outcome = result;
    return result;
  } finally {
    if (outcome !== 'off') {
      await recordDecision(env, {
        at: new Date(now).toISOString(), source: 'event', ...(project ? { project } : {}), ...(requestId ? { request: requestId } : {}),
        queue: trace.queue, urgent: trace.urgent, unblocker: trace.unblocker, outcome, reason: trace.reason || outcome, accounts: [...trace.accounts.values()],
      });
    }
  }
}

async function wakeOneTraced(
  env: Env, now: number, org: string, recent: Woken[], fetcher: typeof fetch | undefined, project: string, requestId: number | undefined, trace: WakeTrace,
): Promise<WakeOneResult> {
  const targets = fireTargets(env);
  if (targets.length === 0 || !env.CLOUD_DISPATCH_TOKEN) return 'off';
  if (await cloudOff(env, now)) { logCloudOffSkip('event_wake', { project, request: requestId ?? null }); return 'off'; } // RT-1312
  // The real queue is recorded whatever stops the wake after this (no room, a cap, spent fires, the gate).
  const waitingAll = await wakeQueue(env, now);
  trace.queue = waitingAll.length;
  trace.urgent = waitingAll.filter((c) => c.urgent === 1).length;
  trace.unblocker = waitingAll.filter((c) => c.unblocker === 1).length;
  const room = targets.reduce((n, t) => n + t.sessions, 0);
  if ((await liveSessions(env, now)) + startingSessions(recent, null) >= room) { trace.reason = 'no_room'; return 'idle'; }
  const { runtime, probe } = await activeRuntime(env, now, fetcher);
  if (!runtime.wake) { trace.reason = 'fallback_runtime'; return 'idle'; } // machines are the runtime while the routine is down
  const toolchain = project ? await projectToolchain(env, project) : '';
  // RT-0793: a lone request of a project woken again within SINGLE_WAKE_GAP_MS waits for the next standby round, so more
  // work can join it in one batch instead of one cold Opus session per request.
  if (project && (await tooSoonForSingle(env, project, now))) { trace.reason = 'too_soon_single'; return 'idle'; }
  // RT-1044: an account lacking a model the request's route needs is no target (a Sonnet-only account never wakes for Opus work).
  const route = requestId ? (await routesOf(env, [requestId])).get(requestId) : undefined;
  const full = await capFullAccounts(env, now, (lane) => startingSessions(recent, lane));
  const assessed = await assessTargets(env, now, route ? { needs: routeModels(route), full } : { full });
  for (const a of assessed.accounts) trace.accounts.set(a.account, { account: a.account, score: a.score, ...(a.reason ? { excluded: a.reason } : {}), ...(a.parts ? { parts: a.parts } : {}) });
  const { min_queue_to_wake: minQueue } = await loadTuning(env);
  let held = false;
  for (const target of assessed.ready) {
    const lane = await laneFor(env, target.name, now);
    const own = (): AccountDecision => trace.accounts.get(target.name) ?? { account: target.name, score: null };
    const note = (excluded: string): void => { trace.accounts.set(target.name, { ...own(), excluded }); };
    // Without a project (older callers) only the organisation decides; a dedicated account then never wakes.
    if (!inLane(project ? lane : { ...lane, skip: [] }, org, project)) { note('lane_mismatch'); continue; }
    if ((await firesFor(env, target, now)) <= 0) { note('fires_spent'); continue; }
    // An overflow account (RT-0659) holds its cap against its own sessions plus every wake still starting.
    const counted = await capSessions(env, now, target, lane);
    const starting = startingSessions(recent, lane);
    if (counted + starting >= target.sessions) { // RT-1547: the decision says what was counted against which cap
      trace.accounts.set(target.name, { ...own(), excluded: 'cap_full', cap: capHoldText(capHold(env, target, lane, now, counted, starting)) });
      continue;
    }
    // RT-1044: the lane's queue must reach min_queue_to_wake, or hold something urgent, an unblocker or aged work.
    const gate = wakeGate(await wakeQueue(env, now, lane), minQueue);
    trace.queue = Math.max(trace.queue, gate.count);
    trace.urgent = Math.max(trace.urgent, gate.urgent);
    trace.unblocker = Math.max(trace.unblocker, gate.unblocker);
    if (!gate.open) { note(gate.reason); held = held || gate.count > 0; continue; }
    // RT-1532: code checks the wake still has work (the event's request still waits, or a free slot) before it fires.
    const check = await precheckWake(env, now, { source: 'event', account: target.name, ...(requestId ? { requestId } : {}), ...(project ? { project } : {}) }, workProbe(env, now, lane, project));
    const pre = precheckNote(check);
    if (pre) trace.accounts.set(target.name, { ...own(), precheck: pre });
    if (!check.proceed) { note('no_work_precheck'); trace.reason = 'no_work_precheck'; return 'idle'; }
    if (probe) await markProbe(env, now);
    const routine = routineFor(env, target, toolchain);
    const outcome = await runtime.wake(routine);
    await recordWake(env, outcome, now);
    if (outcome.ok) {
      await noteWake(env, target.name, now, 'work');
      if (project) await setSetting(env, `wake_last_${project}`, String(now), new Date(now).toISOString());
      console.info(JSON.stringify({ event: 'event_wake', account: target.name, project, ...wakeFields(toolchain, routine) }));
      trace.accounts.set(target.name, { ...own(), queue: gate.count, woke: 1 });
      trace.reason = `woke (${gate.reason})`;
      return 'fired';
    }
    console.warn(JSON.stringify({ event: 'event_wake_failed', account: target.name, status: outcome.status, detail: outcome.detail, ...wakeFields(toolchain, routine) }));
    note('fire_failed');
    if (outcome.status === 429) await coolDown(env, target, outcome.retryAfter, now);
    if (probe) break; // a probe is one wake, answered or not
  }
  trace.reason = held ? 'below_threshold' : 'no_target';
  return held ? 'held' : 'idle';
}

export interface CoordinatorDeps { fire?: Fire; fetcher?: typeof fetch; now?: () => number }

export class DispatchCoordinator {
  private chain: Promise<unknown> = Promise.resolve();
  private prunedAt = 0;

  private readonly env: Env;

  // A Durable Object is an entry point of its own: its D1 statements retry like the Worker's (RT-1210).
  constructor(private readonly state: DurableObjectState, env: Env, private readonly deps: CoordinatorDeps = {}) {
    this.env = withResilientDb(env);
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    try {
      if (request.method === 'GET' && url.pathname === '/wait') {
        const project = url.searchParams.get('project') ?? '';
        if (!project || request.headers.get('Upgrade') !== 'websocket') return new Response('bad wait', { status: 400 });
        // An event found this project's waiter between two asks: answer at once instead of parking.
        const since = Number(url.searchParams.get('since') ?? '');
        const missed = await this.state.storage.get<number>(`${MISS_PREFIX}${project}`);
        if (Number.isFinite(since) && since > 0 && missed !== undefined && missed >= since) return Response.json({ woken: true });
        return this.park(project);
      }
      if (request.method === 'POST' && url.pathname === '/event') {
        const event = await request.json() as DispatchEvent;
        return Response.json({ outcome: await this.serial(() => this.handleEvent(event)) });
      }
      if (request.method === 'POST' && url.pathname === '/fire') {
        const { now } = await request.json() as { now?: number };
        return Response.json({ result: await this.serial(() => this.fire(typeof now === 'number' ? now : this.now())) });
      }
      if (request.method === 'POST' && url.pathname === '/wake') {
        const { project } = await request.json() as { project?: string };
        return Response.json({ woken: project ? this.wake(project) : 0 });
      }
      return new Response('not found', { status: 404 });
    } catch (error) {
      console.error(JSON.stringify({ event: 'dispatch_coordinator_failed', path: url.pathname, error: String(error) }));
      return Response.json({ error: String(error).slice(0, 500) }, { status: 500 });
    }
  }

  /** One step at a time; a failed step does not stop the ones queued behind it. */
  serial<T>(work: () => Promise<T>): Promise<T> {
    const run = this.chain.then(work, work);
    this.chain = run.catch(() => undefined); // the caller of `run` gets the error; the chain only orders the steps
    return run;
  }

  async handleEvent(event: DispatchEvent): Promise<EventOutcome> {
    const now = this.now();
    const key = `${EVENT_PREFIX}${eventKey(event)}`;
    const storage = this.state.storage;
    const seen = await storage.get<Mark>(key);
    if (seen && (seen.state === 'done' || now - seen.at < RUNNING_LEASE_MS)) return 'duplicate';
    await storage.put(key, { state: 'running', at: now } satisfies Mark);
    let outcome: StepOutcome;
    try {
      const step = await dispatchStep(this.env, event.request_id, now, (project) => this.wakeOrRemember(project, now));
      outcome = typeof step === 'string' ? step : await this.sessionFor(step, now);
    } catch (error) {
      await storage.delete(key); // the queue retries the event; a stuck reservation would swallow it
      throw error;
    }
    await storage.put(key, { state: 'done', at: now, outcome } satisfies Mark);
    await this.prune(now);
    console.info(JSON.stringify({ event: 'dispatch_event', kind: event.kind, request: event.request_id, outcome }));
    return outcome;
  }

  /** A full standby round (the cron's, or an event's once the gap has passed); remembers which requests it was for. */
  async fire(now: number): Promise<FireResult> {
    const wokenFor = new Set<number>();
    const result = await (this.deps.fire ?? fireStandby)(this.env, now, this.deps.fetcher, wokenFor);
    if (result === 'fired') {
      // RT-1547: only the requests the round woke a session for are starting. Recording every candidate here counted
      // each queued project as a session still starting, so for FIRE_GAP_MS every event wake saw its account full
      // (cap_full) or the hub without room while most seats were free, and due scheduled work waited.
      const woken = await wokenRequests(this.env, [...wokenFor], now);
      await this.state.storage.put(LAST_FIRE_KEY, { woken, fullAt: now } satisfies LastFire);
    }
    return result;
  }

  /**
   * A session for one event's request. Outside the cron's gap this is a full round, as the cron would run. Inside it:
   * a project a recent wake was for is left to that session (`recent_fire`); a project already at
   * dispatch_tuning.sessions_per_project waits (`project_full`); any other gets one session (`woke_one`, or `no_room`/`idle`/`off`
   * from wakeOne). A single wake holds the cron's next full round SINGLE_WAKE_HOLD_MS, so it does not count that
   * request again before its pass, but never past one FIRE_GAP_MS after the last full round.
   */
  async sessionFor(need: NeedsSession, now: number): Promise<StepOutcome> {
    const last = await getSetting(this.env, FIRED_KEY);
    if (!last || now - Date.parse(last) >= FIRE_GAP_MS) return this.fire(now);
    const log = await this.state.storage.get<LastFire>(LAST_FIRE_KEY);
    const recent = recentWakes(log, now);
    if (recent.some((w) => w.id === need.requestId || w.project === need.projectId)) return 'recent_fire';
    if (need.busy >= (await loadTuning(this.env)).sessions_per_project) return 'project_full';
    const result = await wakeOne(this.env, now, need.org, recent, this.deps.fetcher, need.projectId, need.requestId);
    if (result !== 'fired') return result === 'idle' ? 'no_room' : result === 'held' ? 'below_threshold' : result;
    // The last full round, or the start of this gap when the coordinator never saw one (deploy, fallback fire).
    const fullAt = typeof log?.fullAt === 'number' && now - log.fullAt < 2 * FIRE_GAP_MS ? log.fullAt : Date.parse(last);
    const woken: Woken = { id: need.requestId, project: need.projectId, org: need.org, at: now };
    await this.state.storage.put(LAST_FIRE_KEY, { woken: [...recent, woken], fullAt } satisfies LastFire);
    const hold = Math.min(Math.max(Date.parse(last), now - FIRE_GAP_MS + SINGLE_WAKE_HOLD_MS), fullAt + FIRE_GAP_MS);
    if (hold > Date.parse(last)) await setSetting(this.env, FIRED_KEY, new Date(hold).toISOString(), new Date(now).toISOString());
    return 'woke_one';
  }

  /** Wakes the project's parked sessions; when none is parked, remembers the miss for the waiter's next park. */
  private async wakeOrRemember(project: string, now: number): Promise<number> {
    const woken = this.wake(project);
    if (woken === 0) await this.state.storage.put(`${MISS_PREFIX}${project}`, now);
    return woken;
  }

  /** Wakes every session parked on the project; returns how many were told. */
  wake(project: string): number {
    let woken = 0;
    for (const socket of this.state.getWebSockets(tagOf(project))) {
      try {
        socket.send('wake');
        woken += 1;
      } catch (error) {
        console.warn(JSON.stringify({ event: 'dispatch_wake_send_failed', project, error: String(error) }));
      }
    }
    return woken;
  }

  /** A parked ask: a hibernatable socket tagged with the project, answered 101. */
  park(project: string): Response {
    const pair = new WebSocketPair();
    const [client, server] = [pair[0], pair[1]];
    this.state.acceptWebSocket(server, [tagOf(project)]);
    return new Response(null, { status: 101, webSocket: client });
  }

  webSocketMessage(): void {
    // Parked sockets only listen; nothing a client sends means anything.
  }

  webSocketClose(socket: WebSocket, code: number): void {
    try {
      // 1005, 1006 and 1015 are reported codes a peer may not send: answer them with a normal closure.
      socket.close(code === 1005 || code === 1006 || code === 1015 ? 1000 : code, 'closed');
    } catch (error) {
      console.warn(JSON.stringify({ event: 'dispatch_socket_close_failed', code, error: String(error) }));
    }
  }

  private now(): number {
    return this.deps.now ? this.deps.now() : Date.now();
  }

  private async prune(now: number): Promise<void> {
    if (now - this.prunedAt < PRUNE_EVERY_MS) return;
    this.prunedAt = now;
    const marks = await this.state.storage.list<Mark>({ prefix: EVENT_PREFIX, limit: 1000 });
    const old = [...marks].filter(([, mark]) => now - mark.at > KEY_TTL_MS).map(([key]) => key);
    if (old.length > 0) await this.state.storage.delete(old);
  }
}

// ---------- Worker side ----------

async function post<T>(env: Env, path: string, body: unknown): Promise<T> {
  if (!env.DISPATCH) throw new Error('DISPATCH binding missing');
  const response = await coordinatorStub(env.DISPATCH).fetch(`https://dispatch${path}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  const answer = await response.json() as T & { error?: string };
  if (!response.ok) throw new Error(`dispatch coordinator ${path} answered ${response.status}: ${answer.error ?? ''}`);
  return answer;
}

/**
 * The cron's standby fire: through the coordinator when it is bound (serialised with events), else directly. A
 * coordinator that cannot be reached or fails must not stop the safety net: the cron then fires directly (an event
 * racing it is the lesser harm than no wake at all) and logs `dispatch_coordinator_unreachable`.
 */
export async function fireScheduled(env: Env, now: number, fire: Fire = fireStandby): Promise<FireResult> {
  if (!env.DISPATCH) return fire(env, now);
  try {
    return (await post<{ result: FireResult }>(env, '/fire', { now })).result;
  } catch (error) {
    console.error(JSON.stringify({ event: 'dispatch_coordinator_unreachable', path: '/fire', error: String(error) }));
    return fire(env, now);
  }
}

/** One queued event through the coordinator; throws when it could not be run, so the queue retries it. */
export async function runEvent(env: Env, event: DispatchEvent): Promise<EventOutcome> {
  return (await post<{ outcome: EventOutcome }>(env, '/event', event)).outcome;
}

/**
 * Holds a waiting session's ask until an event wakes its project or `ms` pass; `since` is when the ask began, so an
 * event that came before the park still counts. 'unavailable' (no binding, or the
 * coordinator could not be reached) tells the caller nothing was held, so it keeps the normal poll interval.
 */
export async function holdForWork(env: Env, project: string, ms = HOLD_MS, since = 0): Promise<HoldOutcome> {
  if (!env.DISPATCH) return 'unavailable';
  let socket: WebSocket | null;
  try {
    const query = `project=${encodeURIComponent(project)}${since > 0 ? `&since=${since}` : ''}`;
    const response = await coordinatorStub(env.DISPATCH).fetch(`https://dispatch/wait?${query}`, { headers: { Upgrade: 'websocket' } });
    socket = response.webSocket;
    // An event came for this project after the ask began, while no socket was parked: work is there now.
    if (!socket && response.status === 200 && (await response.json() as { woken?: boolean }).woken === true) return 'woken';
    if (!socket) throw new Error(`dispatch coordinator /wait answered ${response.status} without a socket`);
    socket.accept();
  } catch (error) {
    console.error(JSON.stringify({ event: 'dispatch_hold_failed', project, error: String(error) }));
    return 'unavailable';
  }
  const ws = socket;
  return new Promise<HoldOutcome>((resolve) => {
    let settled = false;
    const done = (outcome: HoldOutcome): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        ws.close(1000, outcome);
      } catch (error) {
        console.warn(JSON.stringify({ event: 'dispatch_hold_close_failed', project, error: String(error) }));
      }
      resolve(outcome);
    };
    const timer = setTimeout(() => done('timeout'), ms);
    ws.addEventListener('message', () => done('woken'));
    // A socket the coordinator dropped (deploy, eviction, error) held nothing reliable: the normal poll interval applies,
    // so a coordinator that keeps failing cannot turn waiting sessions into a tight loop.
    ws.addEventListener('close', () => done('unavailable'));
    ws.addEventListener('error', () => done('unavailable'));
  });
}
