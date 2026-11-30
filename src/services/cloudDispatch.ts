import { capFullAccounts } from './accountCapFull';
import { applyPins, loadPins } from './accountPins';
import type { Actor, Env } from '../env';
import { requestCode } from '../shared';
import { bootstrapSha256, briefSite, cloudBrief, STALL_MINUTES } from './cloudBrief';
import { cloudBriefLean, knowledgeExcerpt } from './cloudBriefLean';
import { mapExcerpt } from './projectMap';
import { SLO_ALLOWS } from './projectSlo';
import { issueCloudPass, type CloudPass } from './cloudPass';
import type { Ctx } from './context';
import {
  type AccountName, type FireTarget, type Lane, type LaneFilter, accountIdOf, asLane, coolDown, inLane, isOverflow, laneFor,
  isLean, lanesOverlap, limitHolds, assessTargets, fireTargets, URGENT_SQL,
} from './accountLanes';
import { askSilentAccounts, dueMeasureProbes } from './measureProbe';
import { coolSilentAccounts, firesFor, noteWake } from './accountSilence';
import { noProgressHolds, releaseHandedOff } from './wakeHygiene';
import { reclaimDueLeases, releaseOrphanCloudHolds } from './dueLeases';
import { liveWaiters } from './cloudWaiters';
import { wakeGate, wakeSlots } from './wakeSlots';
import { precheckNote, precheckWake, type WorkProbe } from './wakePrecheck';
import { opsHold } from './opsAgent';
import { withAccountConfig } from './accountConfig';
import { DEFAULT_TUNING, loadTuning } from './dispatchTuning';
import { syncImacPreference } from './imacPreference';
import { prepareForCloud, prepText } from './cloudPrep';
import { manifestFor, manifestLine } from './needsManifest';
import { type AccountDecision, recordDecision } from './wakeDecisionLog';
import { accountTakes, routeAndRecord, routesOf, routeText, type WorkRoute } from './workRouting';
import { getSetting, setSetting } from './settings';
import { cloudOff, logCloudOffSkip } from './cloudOff';
import { intakeGap } from './noIntake';
import { activeRuntime, markProbe, primaryDown, recordWake, type WakeOutcome } from './sessionRuntime';
import { ingestClaudeLimits } from './claudeAccounts';
import { briefLessons, lessonsText } from './lessons';
import { nextWake, routineFor, wakeFields } from './toolchains';

export {
  ACCOUNT_COOLDOWN_MS, FIRES_PER_ROUND, MAX_CLOUD_SESSIONS, PLAN_CAPACITY, planOf, fireTargets, type ClaudePlan,
} from './accountLanes';
import { act, setWaiting } from './workflow';
import { resumeNoteOf, resumeNoteText } from './resumeNote';
import { noteWakeNamed } from './wakeNamed';
import { refineSkips } from './dispatchSkips';
import { noteRound, type AccountSeen } from './dispatchBlock';
import { reportOverdue } from './overdueReport';
export { reportOverdue, type Overdue } from './overdueReport';
import { capHold, capHoldText, capWho, recordCapFull, roundIdleReason } from './capFullReason';

/**
 * Cloud dispatch (RT-0253, ADR 0045; cloud-first since RT-0281). A Claude cloud routine asks the hub for the next
 * request; the hub claims it for the cloud, starts it, parks it as scheduled and returns the brief with a cloud pass.
 * The cloud works first even while a watcher machine is online: a machine only claims what the cloud cannot do (see
 * cloudFirst): requests a cloud session parked as "[cần iMac]", projects without a GitHub repo, or work the cloud left
 * untouched for CLOUD_GRACE_MS. A request the cloud works keeps its claim while its pass is used (see keepCloudClaim),
 * so a machine and the cloud never work it at once.
 */

export const CLOUD_HOLDER = 'cloud';
/** A cloud claim lasts this long past the session's last call (RT-0560); the session must call the hub more often. */
export const STALL_MS = STALL_MINUTES * 60_000;
/** The hub wakes the routine at most this often (every 5-minute cron round); a running session keeps taking its project's requests. */
export const FIRE_GAP_MS = 4 * 60_000;
/**
 * Default cloud sessions at once on one project (RT-0354); the live value is dispatch_tuning.sessions_per_project
 * (set_dispatch_tuning, no deploy); per-account caps: accountLanes.capacityOf.
 */
export const SESSIONS_PER_PROJECT = DEFAULT_TUNING.sessions_per_project;
/** Work the cloud has left untouched this long falls back to a machine (cloud outage or full). */
export const CLOUD_GRACE_MS = 2 * 3600_000;
/** A request a cloud session parked for something only the iMac has; it waits for the iMac. */
export const NEEDS_IMAC = '[cần iMac]';
/** The note grant() parks a request with while a cloud session works it. */
export const DISPATCH_NOTE = 'Phiên AI trên cloud đang làm';
/** A scheduled request due this long ago with no session call since is reported as `due_not_taken`. */
export const OVERDUE_ALERT_MS = 10 * 60_000;
const DISPATCHER: Actor = { kind: 'agent', id: 'agent:standby', name: 'AI (điều phối dự phòng)', source: 'mcp' };

export type DispatchResult =
  | { state: 'idle'; reason: string }
  | { state: 'work'; code: string; project: string; project_id: string; github: string; brief: string; pass: CloudPass; lean?: boolean };

export interface Candidate {
  id: number; status: string; project_id: string; project_name: string; github: string; title: string; busy: number;
  waiting_blocked_by: number | null;
  /** The toolchain of its project (RT-0667); '' = not known. */
  toolchain: string;
  /** 1 = in progress for more than AGED_MS: woken even when its project is full. */
  aged?: number;
  /** RT-1645: when a scheduled request fell due, when that is older than AGED_MS (null otherwise). */
  due_since?: string | null;
  /** 1 = marked "Gỡ chặn" (RT-0561): a lone one still wakes a session (RT-1044). */
  unblocker?: number;
  /** 1 = urgent priority, critical/blocker severity or an incident (RT-0735): a lone one still wakes a session (RT-1044). */
  urgent?: number;
  /** 1 = a high or urgent bug, or a critical/blocker one (RT-1329): handed out even while cloud is off with no watcher. */
  incident?: number;
  /** The request's own estimate in hours (RT-1047); null = none. */
  estimate_hours?: number | null;
}

/** RT-1250: the rows that count as a live cloud session (shared with sessionHolders, so the log lists what is counted). Needs ?1, ?2, ?6. */
export const BUSY_WHERE = `WHERE cp.revoked = 0 AND COALESCE(cp.last_seen_at, cp.created_at) >= ?1 AND br.status = 'in_progress'
    AND br.claimed_by = 'cloud' AND br.claim_until > ?2
    AND (br.waiting_on = '' OR (br.waiting_on = 'scheduled' AND (br.waiting_note LIKE ?6
      OR (br.waiting_until <= ?2 AND COALESCE(cp.last_seen_at, cp.created_at) >= br.waiting_until))))
    AND NOT (br.waiting_on = 'scheduled' AND br.waiting_until <= ?2 AND COALESCE(cp.last_seen_at, cp.created_at) < br.waiting_until)`;

/**
 * Cloud sessions working a project now: live passes (used in the last STALL_MINUTES) of its requests the cloud still
 * holds in progress and still works: parked with the dispatch note, resumed (no wait), or past its schedule with the
 * pass seen since. A session that moved on from a delivered request, or parked it (waiting on the owner, partner, hub
 * or with a schedule of its own), no longer counts for it, nor does one whose request fell due after the pass was
 * last seen (the session is gone, like PARKED). A lead session's batch
 * counts once, however many of its requests have live passes (RT-0362, RT-0360). Per account (byAccount, RT-0659) only
 * batch sessions count, since only dispatch_batches records the account; the routines always ask in batch mode.
 */
export const busySql = (byAccount: boolean): string => `SELECT br.project_id, COUNT(DISTINCT COALESCE('b' || bi.batch_id, 'r' || br.id)) AS n
  FROM cloud_passes cp JOIN requests br ON br.id = cp.request_id
  LEFT JOIN batch_items bi ON bi.request_id = br.id AND bi.active = 1
  ${byAccount ? 'JOIN dispatch_batches db ON db.id = bi.batch_id AND db.account = ?8' : ''}
  ${BUSY_WHERE}
  GROUP BY br.project_id`;
const BUSY = busySql(false);

/**
 * A request whose session has gone: the session parked it (waiting on someone, or on a schedule of its own), then the
 * wait became a due schedule after the session's last call. Its claim (if the cloud's mark is still there) and pass no
 * longer count, so the answer is taken at once instead of after the two-hour lease (RT-0357: owner answers sat for up
 * to two hours). Since RT-0735 parking releases the mark, so an unclaimed request qualifies the same way.
 * Needs `r` (requests) and `cp` (its cloud pass) in scope and ?2 bound to now.
 */
const PARKED = `(r.claimed_by IN ('', 'cloud') AND r.waiting_on = 'scheduled' AND r.waiting_until <= ?2
  AND COALESCE(cp.last_seen_at, cp.created_at, '') < r.waiting_until)`;

/**
 * RT-0894: the cloud's request is held by a lead session's batch that is still alive: its request is in an active batch
 * and some pass of that batch was seen since ?12. A lapsed claim or dispatch schedule (STALL_MS, PARKED) does not hand
 * such a request to another session; the health job releases it once the batch has been silent for dispatch_tuning.batch_silent_minutes.
 * RT-0882: a batch whose session reported unsaved changes (dispatch_batches.dirty) is held up to batch_dirty_hold_minutes
 * instead, the same bound the health job keeps it for. Needs `r` in scope, ?12 bound to now minus the silence and ?13
 * to now minus the dirty hold.
 */
const LIVE_BATCH_HOLD = `(r.claimed_by = 'cloud' AND EXISTS (SELECT 1 FROM batch_items hb JOIN dispatch_batches hd ON hd.id = hb.batch_id
  WHERE hb.request_id = r.id AND hb.active = 1
  AND (SELECT MAX(COALESCE(hp.last_seen_at, hp.created_at)) FROM batch_items sb JOIN cloud_passes hp ON hp.request_id = sb.request_id
    WHERE sb.batch_id = hb.batch_id AND sb.active = 1) >= CASE WHEN hd.dirty = 1 THEN ?13 ELSE ?12 END))`;

/**
 * An incident (RT-0735; same rule as valueModel.isIncident and the self-check's incident_idle): a bug of high or
 * urgent priority, or of critical or blocker severity, as every product alert is filed. Needs `r` in scope.
 */
export const INCIDENT = `(r.type = 'bug' AND (r.priority IN ('urgent', 'high') OR COALESCE(r.severity, '') IN ('critical', 'blocker')))`;

/** Default age past which started work goes first (owner 2026-11-24); live: dispatch_tuning.aged_minutes. */
export const AGED_MS = DEFAULT_TUNING.aged_minutes * 60_000;
/**
 * A request in progress for more than AGED_MS: it goes before ordinary work (oldest start first) and past the project's
 * session cap, so a request that already ran long is finished before new work starts. An approved request nobody has
 * started for as long ages the same way (approval time), so a full project never starves its queue: RT-0930/0931 sat
 * approved 2.7 hours while one project's sessions took only in-progress work. Needs `r` in scope and ?11.
 */
/** RT-1645: a scheduled request overdue for as long as AGED_MS ages the same, most overdue first, so it is never starved by newer leads. */
const DUE_LONG = `r.waiting_on = 'scheduled' AND r.waiting_until <> '' AND r.waiting_until <= ?11`;
const AGED = `((r.status = 'in_progress' AND COALESCE(NULLIF(r.started_at, ''), NULLIF(r.decided_at, ''), NULLIF(r.updated_at, ''), 'z') <= ?11)
  OR (r.status = 'approved' AND COALESCE(NULLIF(r.decided_at, ''), NULLIF(r.updated_at, ''), 'z') <= ?11)
  OR (${DUE_LONG}))`;
/**
 * Priority with age (RT-1047): urgent 0 .. low 3, minus one step per ?14 minutes since approval (up to 4 steps; ?14 = 0
 * turns it off). Old ordinary work thereby reaches rank <= 0 and, being older, goes before a new urgent request.
 */
export const PRIORITY_RANK = `(CASE r.priority WHEN 'urgent' THEN 0 WHEN 'high' THEN 1 WHEN 'normal' THEN 2 ELSE 3 END
  - CASE WHEN ?14 > 0 AND COALESCE(r.decided_at, '') <> ''
      THEN MIN(4, MAX(0, CAST((julianday(?2) - julianday(r.decided_at)) * 1440 / ?14 AS INTEGER))) ELSE 0 END)`;
/**
 * When an aged request began to wait for the cloud: its start, or for approved work its approval. Started work still goes first.
 * RT-1044: a request in progress with no start time falls back to its approval, then its last update, so it still ages
 * ('z' sorts after any ISO time: nothing known, never aged).
 */
const AGED_SINCE = `CASE WHEN ${DUE_LONG} THEN r.waiting_until ELSE COALESCE(NULLIF(r.started_at, ''), NULLIF(r.decided_at, ''), r.updated_at) END`;

/**
 * RT-0886: a live pass only keeps a request away from the dispatcher while the cloud still holds it (claim not expired).
 * A due request nobody holds (the session parked it, or its claim lapsed) was hidden for STALL_MINUTES whenever the
 * session's last call came after the schedule fell due (a schedule set "due at once"), and showed up as `due_not_taken`.
 */
/**
 * Requests the cloud may take now. With `projectId` (a session asking for its next request) only that project's;
 * without it, only of projects with fewer than SESSIONS_PER_PROJECT sessions (RT-0354: sessions of one project run in
 * parallel and keep off each other's files through declare_scope). Unblockers come first (RT-0561), then incidents
 * (RT-0735: an approved alert must never wait behind ordinary work), then work in progress past AGED_MS (oldest start
 * first, even when its project is full), then the most urgent, then the least served
 * project, so new sessions spread over projects. A lane with a toolchain (a toolchain routine's session, RT-0667) only
 * takes projects of that toolchain.
 */
export async function candidates(env: Env, now: number, projectId?: string, filter: LaneFilter = null, account = ''): Promise<Candidate[]> {
  const found = await candidatesRaw(env, now, projectId, filter); // pins (accountPins.ts): offered first to their account, to no other
  return account ? applyPins(found, await loadPins(env), account) : found;
}
async function candidatesRaw(env: Env, now: number, projectId?: string, filter: LaneFilter = null): Promise<Candidate[]> {
  const lane = asLane(filter);
  const at = new Date(now).toISOString();
  const stalled = new Date(now - STALL_MS).toISOString();
  const tuning = await loadTuning(env);
  const prefer = JSON.stringify(lane.prefer ?? []); // owner 2026-11-30: projects this account works first (account config `prefer`), ordinary work only
  await syncImacPreference(env, now, tuning); // RT-1056: upgrade work goes to the online iMac before the cloud sees it
  const { results } = await env.DB.prepare(
    `WITH busy AS (${BUSY})
     SELECT r.id, r.status, r.title, r.estimate_hours, r.project_id, r.waiting_blocked_by, p.name AS project_name, p.github, p.toolchain, COALESCE(b.n, 0) AS busy,
       CASE WHEN ${AGED} THEN 1 ELSE 0 END AS aged, r.unblocker, CASE WHEN ${DUE_LONG} THEN r.waiting_until END AS due_since,
       CASE WHEN ${URGENT_SQL} THEN 1 ELSE 0 END AS urgent, CASE WHEN ${INCIDENT} THEN 1 ELSE 0 END AS incident FROM requests r
       JOIN projects p ON p.id = r.project_id
       LEFT JOIN busy b ON b.project_id = r.project_id
       LEFT JOIN cloud_passes cp ON cp.request_id = r.id
     WHERE p.active = 1 AND p.github <> '' AND r.requires_imac = 0
       AND (r.claimed_by = '' OR r.claim_until <= ?2 OR ${PARKED})
       AND NOT ${LIVE_BATCH_HOLD}
       AND ${SLO_ALLOWS}
       AND (r.status = 'approved' OR (r.status = 'in_progress' AND (r.waiting_on = ''
         OR (r.waiting_on = 'scheduled' AND r.waiting_until <= ?2 AND r.waiting_note NOT LIKE ?3))))
       AND (NOT COALESCE(cp.revoked = 0 AND COALESCE(cp.last_seen_at, cp.created_at) >= ?1
         AND r.claimed_by = 'cloud' AND r.claim_until > ?2, 0) OR ${PARKED})
       AND ((?4 IS NULL AND (COALESCE(b.n, 0) < ?5 OR (?5 > 1 AND (r.unblocker = 1 OR ${AGED})))
         AND NOT EXISTS (SELECT 1 FROM requests o WHERE o.project_id = r.project_id AND o.id <> r.id AND o.status = 'in_progress'
           AND o.claimed_by NOT IN ('', 'cloud') AND o.claim_until > ?2)) OR r.project_id = ?4)
       AND (?7 IS NULL OR p.org IN (SELECT value FROM json_each(?7)))
       AND (?8 IS NULL OR r.project_id IN (SELECT value FROM json_each(?8)))
       AND r.project_id NOT IN (SELECT value FROM json_each(?9))
       AND (?10 IS NULL OR p.toolchain = ?10)
     ORDER BY r.unblocker DESC, CASE WHEN ${INCIDENT} THEN 0 ELSE 1 END, CASE WHEN ${AGED} THEN 0 ELSE 1 END,
       CASE WHEN ${AGED} AND r.status = 'approved' THEN 1 ELSE 0 END, CASE WHEN ${AGED} THEN ${AGED_SINCE} END, CASE WHEN r.project_id IN (SELECT value FROM json_each(?15)) THEN 0 ELSE 1 END, ${PRIORITY_RANK}, COALESCE(NULLIF(r.decided_at, ''), r.created_at), COALESCE(b.n, 0), r.id
     LIMIT 40`,
  ).bind(stalled, at, `${NEEDS_IMAC}%`, projectId ?? null, tuning.sessions_per_project, `${DISPATCH_NOTE}%`, orgsJson(lane.orgs), orgsJson(lane.projects), JSON.stringify([...lane.skip, ...tuning.imac_only_projects]), lane.toolchain || null,
    new Date(now - tuning.aged_minutes * 60_000).toISOString(), new Date(now - tuning.batch_silent_minutes * 60_000).toISOString(),
    new Date(now - Math.max(tuning.batch_silent_minutes, tuning.batch_dirty_hold_minutes) * 60_000).toISOString(),
    tuning.priority_age_boost_minutes, prefer).all<Candidate>();
  // RT-0793: leave to other accounts the work that needs a model this account is not enabled for.
  if (lane.models && results.length > 0) {
    const routes = await routesOf(env, results.map((c) => c.id));
    return results.filter((c) => { const route = routes.get(c.id); return !route || accountTakes(lane.models, route); });
  }
  return results;
}

/** What held the request before a claim: a cloud session that fell silent is released on record (RT-0560). */
interface Holder {
  claimed_by: string; claim_until: string; claimed_at: string | null; claim_account: string | null; session: string | null; last_seen_at: string | null;
  waiting_on: string; waiting_note: string;
}

/** Takes the request for the cloud unless someone took it meanwhile. */
async function claim(env: Env, id: number, now: number, account = ''): Promise<boolean> {
  const at = new Date(now).toISOString();
  const before = await env.DB.prepare(
    `SELECT r.claimed_by, r.claim_until, r.claimed_at, r.claim_account, r.waiting_on, r.waiting_note, cp.session, COALESCE(cp.last_seen_at, cp.created_at) AS last_seen_at
       FROM requests r LEFT JOIN cloud_passes cp ON cp.request_id = r.id WHERE r.id = ?`,
  ).bind(id).first<Holder>();
  const done = await env.DB.prepare(
    `UPDATE requests AS r SET claimed_by = ?1, claim_until = ?3, claimed_at = ?2, claim_renewed_at = ?2, claim_account = ?5 WHERE r.id = ?4 AND (r.claimed_by = '' OR r.claim_until <= ?2
       OR (r.claimed_by = 'cloud' AND r.waiting_on = 'scheduled' AND r.waiting_until <= ?2 AND NOT EXISTS (
         SELECT 1 FROM cloud_passes cp WHERE cp.request_id = r.id AND COALESCE(cp.last_seen_at, cp.created_at) >= r.waiting_until)))`,
  ).bind(CLOUD_HOLDER, at, new Date(now + STALL_MS).toISOString(), id, account).run();
  const taken = (done.meta.changes ?? 0) > 0;
  // Only a session that went silent while working is released; one that parked itself and is now due resumes normally.
  const silent = before?.waiting_on === '' || (before?.waiting_on === 'scheduled' && before.waiting_note.startsWith(DISPATCH_NOTE));
  if (taken && before?.claimed_by === CLOUD_HOLDER && before.session && silent) await logRelease(env, id, before, at);
  return taken;
}

/**
 * The claim of a cloud session lasts STALL_MINUTES past its last call (RT-0560): a silent session loses it by itself,
 * without the self-check, and the release names the session so it can be traced. Not a health_fix: no lesson.
 */
async function logRelease(env: Env, id: number, held: Holder, at: string): Promise<void> {
  const detail = `Hub nhả quyền giữ của phiên cloud im lặng quá ${STALL_MINUTES} phút (account ${held.claim_account || 'không rõ'}, phiên ${held.session}, gọi hub lần cuối `
    + `${held.last_seen_at ?? 'không rõ'}, giữ từ ${held.claimed_at ?? 'không rõ'}, hạn giữ ${held.claim_until || 'không có'}) và giao cho phiên mới.`;
  await env.DB.prepare("INSERT INTO events (request_id, actor, actor_kind, kind, detail, created_at) VALUES (?, ?, 'agent', 'claim_released', ?, ?)")
    .bind(id, DISPATCHER.name, detail, at).run();
  console.info(JSON.stringify({ event: 'cloud_claim_released', request: requestCode(id), session: held.session, last_seen_at: held.last_seen_at }));
}

async function summaryOf(env: Env, id: number, projectId: string): Promise<string> {
  const row = await env.DB.prepare("SELECT summary FROM triage WHERE request_id = ? AND state = 'ok' ORDER BY id DESC LIMIT 1")
    .bind(id).first<{ summary: string }>();
  // RT-0507: the rules learned from this project's past rework ride along in the brief.
  return [row?.summary ?? '', lessonsText(await briefLessons(env, projectId))].filter(Boolean).join('\n\n');
}

const orgsJson = (orgs: string[] | null): string | null => (orgs ? JSON.stringify(orgs) : null);

/** Requests of the lane (all when null) a session may be woken for now, in candidates() order; the ops agent's held ones left out. */
export async function wakeQueue(env: Env, now: number, lane: LaneFilter = null): Promise<Candidate[]> {
  const queue: Candidate[] = [];
  const found = await candidates(env, now, undefined, lane);
  const resting = await noProgressHolds(env, found.map((c) => c.id), now); // RT-0904: sessions keep ending without progress
  for (const candidate of found) {
    if (resting.has(candidate.id)) continue;
    if (candidate.status === 'approved' && await opsHold(env, candidate.id, now)) continue; // the ops agent holds it
    queue.push(candidate);
  }
  return queue;
}

export { wakeGate, type WakeGate } from './wakeSlots';

/** RT-1532: the live answers of the pre-wake work check (wakePrecheck), for an account's lane (and an event's project). */
export const workProbe = (env: Env, now: number, lane: LaneFilter, project = ''): WorkProbe => ({
  stillWaiting: async (id, inProject) => (await candidates(env, now, inProject || undefined, lane)).some((c) => c.id === id),
  freeSlots: async () => (await wakeSlots(env, now, (await wakeQueue(env, now, lane)).filter((c) => !project || c.project_id === project))).length,
});

/**
 * Cloud sessions working or waiting for work now, over all projects (of `orgs` when given). With `account`, only that
 * account's: its batches (dispatch_batches.account) and waiters; an overflow account works every organisation, so
 * its plan's session cap is held against its own sessions, not everyone's (RT-0659).
 */
export async function liveSessions(env: Env, now: number, filter: LaneFilter = null, account?: AccountName): Promise<number> {
  const lane = asLane(filter);
  const binds: unknown[] = [new Date(now - STALL_MS).toISOString(), new Date(now).toISOString(), null, null, null, `${DISPATCH_NOTE}%`,
    orgsJson(lane.orgs), account ?? null, orgsJson(lane.projects), JSON.stringify(lane.skip)];
  const row = await env.DB.prepare(`WITH busy AS (${busySql(Boolean(account))}) SELECT COALESCE(SUM(b.n), 0) AS n FROM busy b
      JOIN projects p ON p.id = b.project_id WHERE (?7 IS NULL OR p.org IN (SELECT value FROM json_each(?7)))
        AND (?9 IS NULL OR p.id IN (SELECT value FROM json_each(?9))) AND p.id NOT IN (SELECT value FROM json_each(?10))`)
    .bind(...binds)
    .first<{ n: number }>();
  const waiters = (await liveWaiters(env, now))
    .filter((w) => inLane(lane, w.org, w.project_id) && (!account || w.account === account)).length;
  return (row?.n ?? 0) + waiters;
}

/**
 * Sessions the cap of `target` is held against: its own for an account without an organisation lane (overflow or
 * dedicated to projects, RT-0659), else those of its lane.
 */
export async function capSessions(env: Env, now: number, target: Pick<FireTarget, 'name'>, lane: LaneFilter): Promise<number> {
  return isOverflow(env, target.name) ? liveSessions(env, now, null, target.name) : liveSessions(env, now, lane);
}

/**
 * Why a machine must leave this request to the cloud, or '' when the machine may take it. Only while cloud dispatch
 * is configured and not switched off (cloudOff.ts, RT-1312); the cloud cannot take a project without a GitHub repo, nor a request it parked as "[cần iMac]".
 */
export async function cloudFirst(env: Env, id: number, now = Date.now()): Promise<string> {
  if (!env.CLOUD_DISPATCH_TOKEN || (await cloudOff(env, now))) return '';
  const row = await env.DB.prepare(
    `SELECT r.status, r.waiting_note, r.updated_at, r.requires_imac, r.priority, r.severity, p.github, p.active FROM requests r JOIN projects p ON p.id = r.project_id
      WHERE r.id = ?`,
  ).bind(id).first<{ status: string; waiting_note: string; updated_at: string; requires_imac: number; priority: string; severity: string | null; github: string; active: number }>();
  if (!row || !row.active || !row.github) return '';
  if (row.requires_imac === 1) return ''; // only the iMac works it (RT-0427)
  if (row.status !== 'approved' && row.status !== 'in_progress') return '';
  if ((row.waiting_note ?? '').startsWith(NEEDS_IMAC)) return '';
  // A hard request (high/urgent priority, critical/blocker severity) may also go to a machine while no cloud session is
  // working it right now; the claim lease still keeps two workers off the same request.
  const hard = row.priority === 'high' || row.priority === 'urgent' || row.severity === 'critical' || row.severity === 'blocker';
  if (hard && !(await projectSessionLive(env, id, now))) return '';
  if (await primaryDown(env)) return ''; // the routine is down: machines are the fallback runtime (RT-0508)
  if (now - Date.parse(row.updated_at) > CLOUD_GRACE_MS && !(await projectSessionLive(env, id, now))) return '';
  return 'cloud làm trước; máy chỉ nhận việc cần iMac';
}

/**
 * A cloud session is working this request's project now. It takes the project's requests in turn, so a request that
 * waited past CLOUD_GRACE_MS behind a sibling is queued, not left: it must not fall back to a machine (RT-0311 went to
 * the iMac while the DevLibrary session was still on RT-0261).
 */
async function projectSessionLive(env: Env, id: number, now: number): Promise<boolean> {
  const row = await env.DB.prepare(
    `SELECT 1 AS live FROM cloud_passes cp JOIN requests r ON r.id = cp.request_id
      WHERE r.project_id = (SELECT project_id FROM requests WHERE id = ?) AND cp.revoked = 0
        AND COALESCE(cp.last_seen_at, cp.created_at) >= ? LIMIT 1`,
  ).bind(id, new Date(now - STALL_MS).toISOString()).first<{ live: number }>();
  return row !== null;
}

/**
 * Run from the hub cron (every 5 minutes): wake a cloud session for each request that waits while its project has a
 * free slot (at most FIRES_PER_ROUND a round, SESSIONS_PER_PROJECT per project, MAX_CLOUD_SESSIONS at once), whether or
 * not a watcher machine is online (cloud-first, RT-0281). Off while the fire URL or token is unset. Each woken session
 * asks /mcp/dispatch, takes the next request and then its project's next ones; declare_scope keeps parallel sessions
 * of one project off each other's files (RT-0354).
 */
export async function fireStandby(rawEnv: Env, now = Date.now(), fetcher: typeof fetch = fetch, wokenFor = new Set<number>()): Promise<'off' | 'idle' | 'fired'> {
  const env = await withAccountConfig(rawEnv); // RT-0793: stored per-account configuration
  // First, so a lease taken back here is a candidate in this same round (RT-0392), and the cloud's marks that stand
  // for no session are gone before anything reads them (RT-0735).
  await reclaimDueLeases(env, now);
  await releaseOrphanCloudHolds(env, now);
  await releaseHandedOff(env, now); // RT-0904: a session that handed off and ended frees its request now, not after the stall window
  const overdue = await reportOverdue(env, now);
  await coolSilentAccounts(env, now); // wakes nobody answered: the account is out of usage (owner 2026-11-21)
  const round: Round = { reason: '', wokenFor, accounts: new Map(), seen: new Map() }; // wokenFor: the coordinator's record of real wakes (RT-1547)
  let state: 'off' | 'idle' | 'fired';
  try {
    state = await fireRound(env, now, fetcher, round);
  } catch (error) {
    await refineSkips(env, now, 'fire_failed').catch(skipsFailed);
    await logIncidentsLeft(env, now, 'fire_failed', round.wokenFor).catch(incidentLogFailed);
    await logRound(env, now, round, 'failed', 'fire_failed').catch(decisionLogFailed);
    throw error;
  }
  // The logs explain the round; they must never fail it. RT-1648: each overdue request waiting on the queue first gets the
  // exact constraint the round found (dispatchBlock), and the seats are noted (RT-1250) with the eligible caps and who was left out.
  const queued = overdue.filter((item) => !item.claim_live && item.blocked_by === 'queue').map((item) => item.id);
  if ((state === 'idle' && (round.reason === 'no_room' || round.reason === 'cap_full')) || queued.length > 0) {
    await noteRound(env, now, round, queued).catch(holdersFailed);
  }
  if (state !== 'fired') await refineSkips(env, now, round.reason).catch(skipsFailed);
  await logIncidentsLeft(env, now, state === 'fired' ? 'no_wake_for_it' : round.reason || state, round.wokenFor).catch(incidentLogFailed);
  await logRound(env, now, round, state, state === 'fired' ? 'woke' : round.reason || state).catch(decisionLogFailed);
  return state;
}

/**
 * What a standby round did, for the incident log: why it woke nobody, and the requests it woke sessions for; and, for the
 * wake decision log (RT-1044), what each account's standing was.
 */
interface Round { reason: string; wokenFor: Set<number>; accounts: Map<string, AccountDecision>; seen: Map<string, AccountSeen> }

const skipsFailed = (error: unknown): void => {
  console.error(JSON.stringify({ event: 'dispatch_skips_failed', error: String(error).slice(0, 200) }));
};
const holdersFailed = (error: unknown): void => {
  console.error(JSON.stringify({ event: 'dispatch_holders_failed', error: String(error).slice(0, 200) }));
};
const incidentLogFailed = (error: unknown): void => {
  console.error(JSON.stringify({ event: 'incident_log_failed', error: String(error).slice(0, 200) }));
};
const decisionLogFailed = (error: unknown): void => {
  console.error(JSON.stringify({ event: 'wake_decision_round_failed', error: String(error).slice(0, 200) }));
};

/** RT-1044: the round's decision into the wake log; a round that found nothing waiting has nothing to explain. */
async function logRound(env: Env, now: number, round: Round, outcome: string, reason: string): Promise<void> {
  if (reason === 'gap' || outcome === 'off') return;
  const waiting = await wakeQueue(env, now);
  if (waiting.length === 0 && outcome !== 'fired') return;
  await recordDecision(env, {
    at: new Date(now).toISOString(), source: 'round', queue: waiting.length,
    urgent: waiting.filter((c) => c.urgent === 1).length, unblocker: waiting.filter((c) => c.unblocker === 1).length,
    outcome, reason, accounts: [...round.accounts.values()],
  });
}

/**
 * An incident the cloud cannot take at all says so once per NOT_DISPATCHABLE_LOG_MS, or at once when its facts change,
 * not every round. Per isolate (no D1 write): a fresh isolate logs it again, which is harmless.
 */
export const NOT_DISPATCHABLE_LOG_MS = 3600_000;
const notDispatchableLogged = new Map<number, { at: number; facts: string }>();

function shouldLogNotDispatchable(id: number, facts: string, now: number): boolean {
  for (const [key, seen] of notDispatchableLogged) if (now - seen.at >= NOT_DISPATCHABLE_LOG_MS) notDispatchableLogged.delete(key);
  const seen = notDispatchableLogged.get(id);
  if (seen && seen.facts === facts) return false;
  notDispatchableLogged.set(id, { at: now, facts });
  return true;
}

/**
 * RT-0735: every approved incident no session holds that a round did not wake a session for is logged with the
 * round's reason (`incident_not_dispatched`), or `not_dispatchable` with the facts when the cloud cannot take it at all
 * (no repo, iMac only, a live hold, the ops agent first, the project full), so a waiting alert is never silent; that
 * second kind is rate-limited (shouldLogNotDispatchable).
 */
async function logIncidentsLeft(env: Env, now: number, reason: string, wokenFor: Set<number>): Promise<void> {
  const at = new Date(now).toISOString();
  const { results } = await env.DB.prepare(
    `SELECT r.id, r.project_id, r.claimed_by, r.claim_until, r.requires_imac, p.github <> '' AS github FROM requests r
       JOIN projects p ON p.id = r.project_id
      WHERE r.status = 'approved' AND ${INCIDENT} AND (r.claimed_by = '' OR r.claim_until <= ?) ORDER BY r.id LIMIT 20`,
  ).bind(at).all<{ id: number; project_id: string; claimed_by: string; claim_until: string; requires_imac: number; github: number }>();
  const left = results.filter((row) => !wokenFor.has(row.id));
  if (left.length === 0) return;
  const queued = new Set((await wakeQueue(env, now)).map((c) => c.id));
  for (const row of left) {
    const dispatchable = queued.has(row.id);
    const facts = {
      reason: dispatchable ? reason : 'not_dispatchable', github: row.github === 1, requires_imac: row.requires_imac,
      ops_hold: dispatchable ? false : Boolean(await opsHold(env, row.id, now)), holder: row.claimed_by,
    };
    if (!dispatchable && !shouldLogNotDispatchable(row.id, JSON.stringify(facts), now)) continue;
    console.warn(JSON.stringify({ event: 'incident_not_dispatched', request: requestCode(row.id), project: row.project_id, ...facts }));
  }
}

async function fireRound(env: Env, now: number, fetcher: typeof fetch, round: Round): Promise<'off' | 'idle' | 'fired'> {
  if (fireTargets(env).length === 0 || !env.CLOUD_DISPATCH_TOKEN) return 'off';
  // RT-1335: cloud off with no watcher alive for a while leaves no intake path; then only unblockers (the watcher's own schedule) are woken.
  // RT-1329: the same path also hands out high incidents at once, and without waiting for the alert threshold.
  const gap = await intakeGap(env, now);
  const recovery = gap && (await wakeQueue(env, now)).some((c) => c.unblocker === 1 || c.incident === 1);
  if (!recovery && (await cloudOff(env, now))) { logCloudOffSkip('standby_round'); round.reason = 'cloud_off'; return 'off'; } // RT-1312
  if (recovery) logCloudOffSkip('standby_round_recovery', { only: 'unblocker,incident' });
  // Silent accounts (no fresh limit reading) are out of dispatch; ask each to measure and report once an hour.
  if ((await dueMeasureProbes(env, now)).length > 0) {
    const { runtime } = await activeRuntime(env, now, fetcher);
    if (runtime.wake) await askSilentAccounts(env, now, runtime.wake);
  }
  const last = await getSetting(env, 'standby_fired_at');
  if (last && now - Date.parse(last) < FIRE_GAP_MS) {
    console.info(JSON.stringify({ event: 'standby_idle', reason: 'gap' }));
    round.reason = 'gap';
    return 'idle';
  }
  for (const [account, hold] of await limitHolds(env, now)) {
    console.info(JSON.stringify({ event: 'standby_account_held', account, ...hold }));
  }
  const assessed = await assessTargets(env, now, { full: await capFullAccounts(env, now) });
  for (const a of assessed.accounts) round.accounts.set(a.account, { account: a.account, score: a.score, ...(a.reason ? { excluded: a.reason } : {}), ...(a.parts ? { parts: a.parts } : {}) });
  if (assessed.ready.length === 0) {
    console.info(JSON.stringify({ event: 'standby_idle', reason: 'all_accounts_cooling' }));
    round.reason = 'all_accounts_cooling';
    return 'idle';
  }
  // Sessions start through the runtime port (RT-0508): the routine, or, while it is down, machines pulling work
  // themselves, with one routine probe per PROBE_GAP_MS to see whether it is back.
  const { runtime, probe } = await activeRuntime(env, now, fetcher);
  const wake = runtime.wake;
  if (!wake) {
    console.info(JSON.stringify({ event: 'standby_idle', reason: 'fallback_runtime', runtime: runtime.name }));
    round.reason = 'fallback_runtime';
    return 'idle';
  }
  // Each ready account wakes sessions for its own lane (accountLanes). An account that refuses (usage limit, outage)
  // is dropped for the round; after a 429 the other account, now alone, takes every lane in a second pass. An overflow
  // account (no lane, RT-0659) takes what is left of any organisation: wakes this pass by accounts whose lane shares
  // work with it are taken off its slots, and its own off theirs, so one request does not wake two sessions.
  const woken = new Map<AccountName, number>();
  const failed = new Map<AccountName, string>();
  // RT-0667: each wake goes to the routine of the toolchain of the next request with a free slot (wakeSlots) that no
  // earlier wake of the round was for.
  const wokenFor = round.wokenFor;
  const tuning = await loadTuning(env);
  let started = false;
  let belowThreshold = false;
  let skippedNoWork = false;
  for (let pass = 0; pass < 2; pass++) {
    const before = [...woken.values()].reduce((a, b) => a + b, 0);
    const thisPass: Array<{ lane: Lane; overflow: boolean; wakes: number }> = [];
    let cooled = false;
    const standing = pass === 0 ? assessed : await assessTargets(env, now, { full: await capFullAccounts(env, now) });
    for (const target of standing.ready) {
      if (failed.has(target.name)) continue;
      const lane = await laneFor(env, target.name, now);
      const done = woken.get(target.name) ?? 0;
      const overflow = isOverflow(env, target.name);
      const live = await capSessions(env, now, target, lane);
      // Only where an overflow account is involved: lane accounts alone keep exactly their behaviour before RT-0659.
      const shared = thisPass.filter((other) => (overflow || other.overflow) && lanesOverlap(lane, other.lane))
        .reduce((n, other) => n + other.wakes, 0);
      // RT-1044: a lane whose queue is below dispatch_tuning.min_queue_to_wake (and holds nothing urgent) wakes nobody.
      const waiting = (await wakeQueue(env, now, lane)).filter((c) => !recovery || c.unblocker === 1 || c.incident === 1);
      const gate = wakeGate(waiting, tuning.min_queue_to_wake);
      if (!gate.open && gate.count > 0) belowThreshold = true;
      const queue = gate.open ? await wakeSlots(env, now, waiting) : [];
      const slots = queue.length - (pass > 0 ? before : 0) - shared;
      const sofar = [...woken.values()].reduce((a, b) => a + b, 0);
      const fires = (await firesFor(env, target, now)) - done;
      const room = target.sessions - live - done;
      const wakes = Math.min(fires, room, slots, probe ? 1 - sofar : Number.POSITIVE_INFINITY);
      const why = wakes > 0 ? '' : !gate.open ? gate.reason : fires <= 0 ? 'fires_spent' : room <= 0 ? 'cap_full' : slots <= 0 ? 'no_slots' : 'probe_done';
      const cap = why === 'cap_full'
        ? capHoldText(capHold(env, target, lane, now, live + done)) + await capWho(env, now, target.name, STALL_MS, waiting.map((c) => ({ id: c.id, ...(c.due_since ? { due_since: c.due_since } : {}) })))
        : '';
      let precheck: string | undefined;
      let stopped = false; // RT-1648: this account's wakes stopped at the pre-wake work check
      for (let i = 0; i < wakes; i++) {
        const next = nextWake(queue, wokenFor);
        // RT-1532: code checks the wake still has work before a session is started for it (lever idle_check).
        const check = await precheckWake(env, now, { source: 'round', account: target.name, ...(next ? { requestId: next.id, project: next.project_id } : {}) }, workProbe(env, now, lane));
        precheck = precheckNote(check) ?? precheck;
        if (!check.proceed) { skippedNoWork = true; stopped = true; break; }
        if (!started) {
          started = true;
          await setSetting(env, 'standby_fired_at', new Date(now).toISOString(), new Date(now).toISOString());
          if (probe) await markProbe(env, now);
        }
        // RT-0860: the fire text names the request, project and repo this wake is for.
        const routine = {
          ...routineFor(env, target, next?.toolchain ?? ''), lean: isLean(env, target.name),
          ...(next ? { wakeFor: { id: next.id, project_id: next.project_id, github: next.github, toolchain: next.toolchain, needs: await needsLine(env, next.id) } } : {}),
        };
        const labels = wakeFields(next?.toolchain ?? '', routine);
        const outcome = await wake(routine);
        await recordWake(env, outcome, now);
        await noteFireLimits(env, target, outcome, now + i);
        if (outcome.ok) {
          if (next) { wokenFor.add(next.id); await noteWakeNamed(env, target.name, next, now); } // RT-1546: its batch starts there
          woken.set(target.name, (woken.get(target.name) ?? 0) + 1);
          await noteWake(env, target.name, now, 'work');
          console.info(JSON.stringify({ event: 'standby_wake', account: target.name, for_request: next ? requestCode(next.id) : '', ...labels }));
          continue;
        }
        console.warn(JSON.stringify({ event: 'standby_fire_failed', account: target.name, plan: target.plan, status: outcome.status, detail: outcome.detail, runtime: runtime.name, ...labels }));
        failed.set(target.name, `HTTP ${outcome.status} ${outcome.detail}`);
        if (outcome.status === 429) { await coolDown(env, target, outcome.retryAfter, now); cooled = true; }
        break;
      }
      const own = standing.accounts.find((a) => a.account === target.name);
      round.seen.set(target.name, { account: target.name, sessions: target.sessions, counted: live + (woken.get(target.name) ?? 0), lane: new Set(waiting.map((c) => c.id)),
        slots: new Set(queue.map((c) => c.id)), why: failed.has(target.name) ? 'fire_failed' : why || (stopped ? 'no_work_precheck' : '') }); // RT-1648
      round.accounts.set(target.name, {
        account: target.name, score: own?.score ?? null, queue: waiting.length, woke: woken.get(target.name) ?? 0,
        ...(failed.has(target.name) ? { excluded: 'fire_failed' } : why ? { excluded: why } : {}), ...(own?.parts ? { parts: own.parts } : {}),
        ...(precheck ? { precheck } : {}), ...(cap ? { cap } : {}),
      });
      thisPass.push({ lane, overflow, wakes: (woken.get(target.name) ?? 0) - done });
    }
    if (!cooled) break;
  }
  const total = [...woken.values()].reduce((a, b) => a + b, 0);
  if (total === 0 && failed.size > 0) throw new Error(`Standby routine fire failed: ${[...failed].map(([name, why]) => `${name} ${why}`).join('; ')}`);
  if (total === 0) {
    const live = await liveSessions(env, now);
    const room = fireTargets(env).reduce((n, t) => n + t.sessions, 0) - live;
    const slots = (await wakeSlots(env, now, await wakeQueue(env, now))).length;
    // RT-1250/RT-1547: cap_full only when every account with work waiting was at its own cap, stated with the caps.
    round.reason = roundIdleReason([...round.accounts.values()], { room, belowThreshold, skippedNoWork });
    const caps = round.reason === 'cap_full' ? await recordCapFull(env, now, [...round.accounts.values()]).catch((error: unknown) => {
      console.error(JSON.stringify({ event: 'dispatch_cap_full_record_failed', error: String(error).slice(0, 200) })); // the round's answer stands
      return '';
    }) : undefined;
    console.info(JSON.stringify({ event: 'standby_idle', live, room, slots, reason: round.reason, ...(caps !== undefined ? { caps } : {}) }));
    return 'idle';
  }
  console.info(JSON.stringify({ event: 'standby_fired', wakes: total, accounts: fireTargets(env).length, by_account: Object.fromEntries(woken) }));
  return 'fired';
}

/**
 * RT-0603: the hub reads each account's usage from its own routine fires, so the account bar and the usage gates need
 * no machine to push. A fire answer that carries Anthropic's unified rate-limit headers becomes the account's reading
 * (machine "hub", percentages and reset times only; `at` is the wake time plus its index in the round, so the
 * newest answer of a round wins); the names of the rate-limit headers it carried are logged as
 * `routine_limit_headers` so the Worker log shows whether the fire endpoint reports usage at all.
 */
async function noteFireLimits(env: Env, target: FireTarget, outcome: WakeOutcome, at: number): Promise<void> {
  console.info(JSON.stringify({ event: 'routine_limit_headers', account: target.name, headers: outcome.limitHeaders ?? [], usage: !!outcome.limits }));
  // The ingest needs the weekly window; a 5-hour-only answer is logged above and not stored.
  if (!outcome.limits?.seven_day) return;
  const reading = {
    account: accountIdOf(target.name), machine: 'hub', reading_at: new Date(at).toISOString(),
    five_hour: outcome.limits.five_hour, seven_day: outcome.limits.seven_day,
  };
  try {
    await ingestClaudeLimits(env, reading, at);
  } catch (error) {
    // A reading the ingest refuses (e.g. no weekly window) must not stop the fire round: logged, the round goes on.
    console.warn(JSON.stringify({ event: 'routine_limits_rejected', account: target.name, error: String(error).slice(0, 200) }));
  }
}

export interface Granted { code: string; brief: string; pass: CloudPass; route: WorkRoute; lean?: boolean }

/**
 * Claims one candidate for the cloud, starts it, parks it as scheduled and issues its pass; null when someone took it
 * meanwhile or the ops agent holds it. Leaves any earlier batch the request was in (RT-0362).
 */
export async function grant(ctx: Ctx, candidate: Candidate, now: number, session: string, account = ''): Promise<Granted | null> {
  const env = ctx.env;
  const code = requestCode(candidate.id);
  // RT-0735: a candidate not handed out says why, so an idle answer is explained in the log.
  if (candidate.status === 'approved' && await opsHold(env, candidate.id, now)) {
    console.info(JSON.stringify({ event: 'dispatch_skip', request: code, reason: 'ops_hold' }));
    return null;
  }
  if (!(await claim(env, candidate.id, now, account))) {
    console.info(JSON.stringify({ event: 'dispatch_skip', request: code, reason: 'taken_meanwhile' }));
    return null;
  }
  await env.DB.prepare("UPDATE batch_items SET active = 0, released_at = ? WHERE request_id = ? AND active = 1")
    .bind(new Date(now).toISOString(), candidate.id).run();
  const resumed = await resumeNoteOf(env, candidate.id, DISPATCH_NOTE); // read before the park below overwrites it
  if (candidate.status === 'approved') await act(ctx, candidate.id, 'start', { note: 'AI trên cloud bắt đầu xử lý.' });
  await setWaiting(ctx, candidate.id, {
    waiting_on: 'scheduled',
    note: `${DISPATCH_NOTE}.`,
    resume_at: new Date(now + STALL_MS).toISOString(),
  }, { keepClaim: true }); // the dispatch's own "working" park is the session's lease (RT-0735)
  const pass = await issueCloudPass(ctx, candidate.id, session, now);
  const request = await env.DB.prepare('SELECT * FROM requests WHERE id = ?').bind(candidate.id).first<Record<string, unknown>>();
  const route = await routeAndRecord(env, { ...request, id: candidate.id, title: candidate.title }, now);
  const summary = await summaryOf(env, candidate.id, candidate.project_id);
  const sha = await bootstrapSha256(env);
  // RT-0858: a lean account gets the compact brief with the context capsule instead of the long rule files.
  const lean = isLean(env, account);
  const briefRequest = { ...request, code, title: candidate.title };
  const body = lean
    ? cloudBriefLean(briefRequest, candidate.project_name, summary, await projectContext(env, candidate.project_id), pass, briefSite(env), sha)
    : cloudBrief(briefRequest, candidate.project_name, summary, pass, briefSite(env), sha);
  // RT-1072: the hub supplies what the kit lacks (keys from other kits, Fly tokens) before the session starts, then states the prep.
  const project = await env.DB.prepare('SELECT github, toolchain FROM projects WHERE id = ?').bind(candidate.project_id).first<{ github: string; toolchain: string }>();
  let prepared: Awaited<ReturnType<typeof prepareForCloud>> | null = null;
  try {
    prepared = project ? await prepareForCloud(env, request ?? {}, project) : null;
  } catch (error) {
    console.warn(JSON.stringify({ event: 'cloud_prep_failed', request: code, error: String(error) })); // the session still gets its brief
  }
  const brief = [body, prepared ? prepText(prepared.prep, prepared.supplied) : '', resumeNoteText(resumed), routeText(route)].filter(Boolean).join('\n\n');
  return { code, brief, pass, route, ...(lean ? { lean: true } : {}) };
}

/** RT-1165 C: the hub's needs manifest of the request a wake is for, as one fire-text line ('' when it cannot be built). */
async function needsLine(env: Env, id: number): Promise<string> {
  try {
    const manifest = await manifestFor(env, id);
    return manifest ? manifestLine(manifest) : '';
  } catch (error) {
    console.warn(JSON.stringify({ event: 'needs_manifest_failed', request: id, error: String(error).slice(0, 160) })); // the wake goes out without it
    return '';
  }
}

export const dispatcherCtx = (env: Env, defer: Ctx['defer']): Ctx => ({ env, actor: DISPATCHER, defer });

/** The next request for a cloud session (of `projectId` when the session already works one), or why there is none. */
export async function dispatchNext(
  env: Env, defer: Ctx['defer'], now = Date.now(), projectId?: string, lane: LaneFilter = null, account = '',
): Promise<DispatchResult> {
  const ctx = dispatcherCtx(env, defer);
  for (const candidate of await candidates(env, now, projectId, lane, account)) {
    const granted = await grant(ctx, candidate, now, 'standby', account);
    if (!granted) continue;
    console.info(JSON.stringify({ event: 'standby_dispatch', request: granted.code, github: candidate.github }));
    return { state: 'work', ...granted, project: candidate.project_name, project_id: candidate.project_id, github: candidate.github };
  }
  return { state: 'idle', reason: idleReason(projectId) };
}

export const idleReason = (projectId?: string): string => projectId ? 'Dự án này không còn yêu cầu nào cloud làm được lúc này.' : 'Không có yêu cầu nào cloud làm được lúc này.';

/**
 * A cloud session that still reports keeps its request: the claim runs at least STALL_MS past its last call, and the
 * call is its renewal (`claim_renewed_at`, RT-0735). A lead session keeps its whole batch with it: it works the batch's
 * requests in turn, so a call on one is the heartbeat of all (RT-0362). A request it never touches is found by the
 * self-check (batch_item_idle) and handed back. Parking a request on a schedule releases the cloud's mark (setWaiting,
 * RT-0735): a call on it while still parked does not take the mark back, a call once it is due (or resumed) does,
 * unless it waits for the iMac (`requires_imac`, or a "[cần iMac]" park): the cloud never holds those again.
 */
export async function keepCloudClaim(env: Env, requestId: number, now: number): Promise<void> {
  const until = new Date(now + STALL_MS).toISOString();
  const at = new Date(now).toISOString();
  const mine = `(id = ?3 OR id IN (
       SELECT sib.request_id FROM batch_items sib JOIN batch_items own ON own.batch_id = sib.batch_id
        WHERE own.request_id = ?3 AND own.active = 1 AND sib.active = 1))`;
  await env.DB.batch([
    env.DB.prepare(
      `UPDATE requests SET claimed_by = ?2, claim_until = ?1, claimed_at = ?4, claim_renewed_at = ?4,
         claim_account = COALESCE((SELECT b.account FROM dispatch_batches b JOIN batch_items bi ON bi.batch_id = b.id
           WHERE bi.request_id = ?3 AND bi.active = 1 LIMIT 1), '') WHERE id = ?3 AND claimed_by = ''
         AND status = 'in_progress' AND requires_imac = 0 AND waiting_note NOT LIKE ?5
         AND (waiting_on = '' OR (waiting_on = 'scheduled' AND waiting_until <= ?4))`,
    ).bind(until, CLOUD_HOLDER, requestId, at, `${NEEDS_IMAC}%`),
    env.DB.prepare(`UPDATE requests SET claim_until = ?1, claim_renewed_at = ?4 WHERE claimed_by = ?2 AND claim_until < ?1 AND ${mine}`)
      .bind(until, CLOUD_HOLDER, requestId, at),
    // The dispatch's own "working" schedule moves with the claim; a schedule the session set itself is left alone.
    env.DB.prepare(
      `UPDATE requests SET waiting_until = ?1 WHERE claimed_by = ?2 AND waiting_on = 'scheduled' AND waiting_note LIKE ?4
         AND waiting_until < ?1 AND ${mine}`,
    ).bind(until, CLOUD_HOLDER, requestId, `${DISPATCH_NOTE}%`),
  ]);
}

/** RT-1166: what the hub knows of the project for a lean brief: the curated summary plus the part of the project map the request needs. */
async function projectContext(env: Env, projectId: string): Promise<string> {
  const [summary, map] = await Promise.all([knowledgeExcerpt(env, projectId), mapExcerpt(env, projectId)]);
  return [summary, map].filter(Boolean).join('\n\n');
}
