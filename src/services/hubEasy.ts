import type { Env } from '../env';
import type { OpsClient } from '../ai/opsAgent';
import { requestCode } from '../shared';
import { runAcceptCheck } from './acceptCheck';
import { currentCheckSql } from './acceptReview';
import { settleGrant } from './hubEasyGrant';
import { hubCodeHold } from './hubCode';
import {
  HUB_EASY_ACTOR, beginRun, claimForHub, easyCtx, endRun, loadEasyTuning, logHubWork, releaseHub, vnTime,
  type EasyState, type EasyTuning,
} from './hubEasyRuns';
import { vaultReady } from './opsVault';
import { getSetting } from './settings';
import { act, addComment } from './workflow';

/**
 * The hub's easy lane (RT-1512, ADR 0160): requests the hub settles by itself, with no model call of its own, before an
 * iMac or cloud session is woken. Three classes, each switched by dispatch_tuning.hub_easy_classes (default all three,
 * hub_easy_until = expiry of an override), every attempt audited in hub_easy_runs:
 *  - grant: "Cấp cho trợ lý AI: ..." requests (hubEasyGrant.ts). Held from the watchers for hub_easy_hold_minutes after
 *    approval (hubEasyHold, through opsHold), so the hub tries first.
 *  - alert_quiet: an approved alert request filed by a state probe (the signal sweep by default) that nobody took and
 *    whose condition stopped: no alert for hub_easy_alert_quiet_hours, the sweep still reads the project (last read
 *    within SWEEP_FRESH_MS), and no signal of the project is muted. Critical or urgent alerts are never settled here.
 *  - accept_rerun: an AI acceptance check that ended without a verdict (state failed: model error, proxy down) is run
 *    again after hub_easy_rerun_minutes, at most hub_easy_accept_retries times per delivery; and a request a grant
 *    unblocked is checked again once the grant is in place.
 * Out of scope on purpose: money, customer data, passwords, keys, user accounts, deploys. A request the lane cannot
 * settle fully is left to the ops agent and the sessions as before, with one internal note saying why.
 */

type Row = Record<string, unknown>;

const GRANT_TITLE = 'Cấp cho trợ lý AI:%';
const GRANT_SQL = `r.status = 'approved' AND r.requires_imac = 0 AND r.owner_hold = 0 AND r.origin = 'ai_grant' AND r.title LIKE ?
  AND EXISTS (SELECT 1 FROM project_ops o WHERE o.project_id = r.project_id)
  AND NOT EXISTS (SELECT 1 FROM hub_easy_runs h WHERE h.request_id = r.id AND h.class = 'grant')`;
/** Where an alert request says it came from (signalSweep.ts, logSweep.ts). */
export const ALERT_SOURCES: Readonly<Record<string, string>> = {
  signal_sweep: 'quét tín hiệu kênh vận hành (RT-0484)',
  log_scan: 'quét log Fly (RT-1012)',
};
/** The sweep must have read the project this recently for its silence to count. */
export const SWEEP_FRESH_MS = 3 * 3_600_000;
const GRANTS_PER_ROUND = 3;
const ALERTS_PER_ROUND = 2;
const QUEUED_TTL_MS = 24 * 3_600_000;

export interface HubEasyReport { grants: EasyState[]; alerts: EasyState[]; reruns: EasyState[] }

/** For opsHold: a reason to leave a fresh grant (or, opt-in, a simple docs request) to the hub, '' when a watcher may take it. */
export async function hubEasyHold(env: Env, id: number, now: number): Promise<string> {
  const tuning = await loadEasyTuning(env, now);
  if (vaultReady(env) && tuning.classes.has('grant') && tuning.holdMinutes > 0) {
    const since = new Date(now - tuning.holdMinutes * 60_000).toISOString();
    const row = await env.DB.prepare(`SELECT 1 AS x FROM requests r WHERE r.id = ? AND ${GRANT_SQL} AND COALESCE(r.decided_at, '') >= ?`)
      .bind(id, GRANT_TITLE, since).first();
    if (row) return 'hub tự cấp công cụ đọc cho trợ lý AI trước (RT-1512)';
  }
  // RT-1523: class 'code' (off unless hub_easy_classes names it).
  return hubCodeHold(env, id, now, tuning);
}

async function settleGrants(env: Env, now: number): Promise<EasyState[]> {
  if (!vaultReady(env)) return [];
  const { results } = await env.DB.prepare(
    `SELECT r.id, r.project_id, r.description FROM requests r WHERE ${GRANT_SQL} AND (r.claimed_by = '' OR r.claim_until <= ?) ORDER BY r.id LIMIT ?`,
  ).bind(GRANT_TITLE, new Date(now).toISOString(), GRANTS_PER_ROUND).all<Row>();
  const states: EasyState[] = [];
  for (const row of results) states.push(await settleGrant(env, row, now));
  return states;
}

// ---------- alert_quiet ----------

interface SweepRead { at: string; read?: unknown; log_apps?: unknown }

async function sweepEntries(env: Env): Promise<SweepRead[]> {
  const raw = await getSetting(env, 'signal_sweep_log');
  if (!raw) return [];
  try {
    const value = JSON.parse(raw) as unknown;
    return Array.isArray(value) ? (value as SweepRead[]) : [];
  } catch (error) {
    // An unreadable log proves nothing: no alert is settled on it (the caller sees []).
    console.error(JSON.stringify({ event: 'hub_easy_sweep_log_unreadable', error: String(error).slice(0, 200) }));
    return [];
  }
}

/** The sweep slots that looked at this project for this source, newest first. */
export function sweepReads(entries: SweepRead[], source: string, project: string): string[] {
  return entries
    .filter((e) => (source === 'log_scan'
      ? Array.isArray(e.log_apps) && e.log_apps.length > 0
      : Array.isArray(e.read) && (e.read as unknown[]).includes(project)))
    .map((e) => String(e.at)).filter((at) => Number.isFinite(Date.parse(at))).sort().reverse();
}

const sourceOf = (description: string, sources: ReadonlySet<string>): string | null =>
  [...sources].find((s) => ALERT_SOURCES[s] !== undefined && description.includes(ALERT_SOURCES[s])) ?? null;

async function settleQuietAlerts(env: Env, now: number, tuning: EasyTuning): Promise<EasyState[]> {
  const at = new Date(now).toISOString();
  const quietSince = new Date(now - tuning.quietHours * 3_600_000).toISOString();
  const { results } = await env.DB.prepare(
    `SELECT r.id, r.project_id, r.description, r.decided_at,
            (SELECT MAX(a.last_at) FROM alert_incidents a WHERE a.request_id = r.id) AS last_alert,
            (SELECT COALESCE(SUM(a.count), 0) FROM alert_incidents a WHERE a.request_id = r.id) AS alerts
       FROM requests r
      WHERE r.status = 'approved' AND r.requires_imac = 0 AND r.owner_hold = 0 AND r.waiting_on = ''
        AND r.priority <> 'urgent' AND COALESCE(r.severity, '') <> 'critical'
        AND (r.claimed_by = '' OR r.claim_until <= ?)
        AND EXISTS (SELECT 1 FROM alert_incidents a WHERE a.request_id = r.id)
        AND NOT EXISTS (SELECT 1 FROM alert_incidents a WHERE a.request_id = r.id AND a.last_at >= ?)
        AND NOT EXISTS (SELECT 1 FROM hub_easy_runs h WHERE h.request_id = r.id AND h.class = 'alert_quiet' AND h.round_key = COALESCE(r.decided_at, ''))
      ORDER BY r.id LIMIT 20`,
  ).bind(at, quietSince).all<Row>();
  if (results.length === 0) return [];
  const entries = await sweepEntries(env);
  const states: EasyState[] = [];
  for (const row of results) {
    if (states.length >= ALERTS_PER_ROUND) break;
    const source = sourceOf(String(row.description ?? ''), tuning.sources);
    if (!source) continue;
    const project = String(row.project_id);
    const reads = sweepReads(entries, source, project);
    if (!reads[0] || now - Date.parse(reads[0]) > SWEEP_FRESH_MS) continue;
    const muted = await env.DB.prepare("SELECT COUNT(*) AS n FROM signal_mutes WHERE project_id = ? AND ended_at = '' AND expires_at > ?")
      .bind(project, at).first<{ n: number }>();
    if ((muted?.n ?? 0) > 0) continue;
    states.push(await settleQuiet(env, row, source, reads, tuning, now));
  }
  return states;
}

async function settleQuiet(env: Env, row: Row, source: string, reads: string[], tuning: EasyTuning, now: number): Promise<EasyState> {
  const id = Number(row.id);
  const at = new Date(now).toISOString();
  const runId = await beginRun(env, id, 'alert_quiet', String(row.decided_at ?? ''), at);
  if (runId === null) return 'skipped';
  if (!(await claimForHub(env, id, now))) {
    await endRun(env, runId, 'skipped', 'claimed by someone else');
    return 'skipped';
  }
  const ctx = easyCtx(env);
  const last = String(row.last_alert);
  const quietFor = Math.floor((now - Date.parse(last)) / 3_600_000);
  const sweep = source === 'log_scan' ? 'Quét log Fly' : 'Quét tín hiệu kênh vận hành';
  let started = false;
  try {
    await logHubWork(ctx, id, String(row.project_id), `Hub tự kiểm tra cảnh báo đã ngừng (RT-1512): yên ${quietFor} giờ, quét gần nhất ${vnTime(reads[0]!)}.`);
    await act(ctx, id, 'start', {});
    started = true;
    await act(ctx, id, 'deliver', {
      solution: `Hub tự kiểm tra, không sửa mã: cảnh báo này (${Number(row.alerts)} lần) không lặp lại từ ${vnTime(last)}, tức ${quietFor} giờ, quá ngưỡng ${tuning.quietHours} giờ; ${sweep.toLowerCase()} vẫn đọc dự án đều đặn và không thấy lại tín hiệu.`,
      result: 'Tình trạng đã hết. Nếu tín hiệu xuất hiện lại, hub tự mở lại cảnh báo thành yêu cầu mới nêu tên yêu cầu này.',
      verification: [
        `1. Nơi kiểm tra: bảng cảnh báo của hub lúc ${vnTime(at)}. Lần cảnh báo cuối của yêu cầu này lúc ${vnTime(last)}, đã yên ${quietFor} giờ (ngưỡng ${tuning.quietHours} giờ); không có tắt tiếng tín hiệu nào đang bật cho dự án.`,
        `2. ${sweep} đã đọc dự án ${reads.length} lần trong nhật ký quét gần đây, lần mới nhất lúc ${vnTime(reads[0]!)}, không ghi nhận lại cảnh báo này.`,
      ].join('\n'),
      no_tests_reason: 'Không sửa mã: chỉ kiểm tra tín hiệu đã ngừng trên kênh vận hành.',
      no_tasks_reason: 'Việc một bước do hub tự làm: kiểm tra cảnh báo đã ngừng.',
      no_screenshot_reason: 'Không đổi giao diện: chỉ kiểm tra tín hiệu trên kênh vận hành.',
    });
    await releaseHub(env, id);
    await endRun(env, runId, 'done', `quiet ${quietFor}h, ${source}`);
    return 'done';
  } catch (error) {
    const text = String(error).slice(0, 300);
    console.error(JSON.stringify({ event: 'hub_easy_alert_failed', request: requestCode(id), error: text }));
    try {
      await addComment(ctx, id, { body: `Hub chưa tự đóng được cảnh báo đã ngừng (${text})${started ? '; yêu cầu đã bắt đầu' : ''}. Để phiên dự án xử lý.`, internal: true });
    } catch (noted) {
      console.error(JSON.stringify({ event: 'hub_easy_note_failed', request: requestCode(id), error: String(noted).slice(0, 300) }));
    }
    await releaseHub(env, id);
    await endRun(env, runId, 'failed', text);
    return 'failed';
  }
}

// ---------- accept_rerun ----------

/** Runs one acceptance check again; 'queued' back when the check could not run now (budget, no key). */
async function recheck(env: Env, now: number, client: OpsClient | null, runId: number, requestId: number): Promise<EasyState> {
  try {
    const run = await runAcceptCheck(env, now, client, { requestId, force: true });
    if (run.skipped === 'budget' || run.skipped === 'no_key' || run.skipped === 'off') {
      await env.DB.prepare("UPDATE hub_easy_runs SET state = 'queued', reason = ? WHERE id = ?").bind(`waits: ${run.skipped}`, runId).run();
      return 'queued';
    }
    if (run.skipped) {
      await endRun(env, runId, 'skipped', `accept check ${run.skipped}`);
      return 'skipped';
    }
    const state: EasyState = run.state === 'failed' ? 'failed' : 'done';
    await endRun(env, runId, state, `verdict ${run.state}${run.action ? `, ${run.action}` : ''}`);
    return state;
  } catch (error) {
    console.error(JSON.stringify({ event: 'hub_easy_recheck_failed', request: requestCode(requestId), error: String(error).slice(0, 300) }));
    await endRun(env, runId, 'failed', String(error));
    return 'failed';
  }
}

async function rerunAccept(env: Env, now: number, tuning: EasyTuning, client: OpsClient | null): Promise<EasyState[]> {
  if (!client) return [];
  const at = new Date(now).toISOString();
  // A request a grant unblocked: checked again once, if it is still waiting for its acceptance.
  await env.DB.prepare("UPDATE hub_easy_runs SET state = 'skipped', reason = 'expired', finished_at = ? WHERE class = 'accept_rerun' AND state = 'queued' AND created_at < ?")
    .bind(at, new Date(now - QUEUED_TTL_MS).toISOString()).run();
  const queued = await env.DB.prepare(
    `SELECT h.id, h.request_id, r.status FROM hub_easy_runs h JOIN requests r ON r.id = h.request_id
      WHERE h.class = 'accept_rerun' AND h.state = 'queued' ORDER BY h.id LIMIT 1`,
  ).first<{ id: number; request_id: number; status: string }>();
  if (queued) {
    const taken = await env.DB.prepare("UPDATE hub_easy_runs SET state = 'running' WHERE id = ? AND state = 'queued'").bind(queued.id).run();
    if (!taken.meta.changes) return [];
    if (queued.status !== 'delivered') {
      await endRun(env, queued.id, 'skipped', `request is ${queued.status}, not delivered`);
      return ['skipped'];
    }
    return [await recheck(env, now, client, queued.id, queued.request_id)];
  }
  const current = currentCheckSql();
  const { results } = await env.DB.prepare(
    `SELECT r.id, r.delivered_at,
            (SELECT COUNT(*) FROM accept_checks c WHERE c.request_id = r.id AND c.state = 'failed' AND ${current}) AS failed
       FROM requests r
      WHERE r.status = 'delivered' AND r.delivered_at IS NOT NULL AND r.waiting_on <> 'owner'
        AND (SELECT c.state FROM accept_checks c WHERE c.request_id = r.id AND ${current} ORDER BY c.created_at DESC, c.id DESC LIMIT 1) = 'failed'
        AND (SELECT MAX(c.created_at) FROM accept_checks c WHERE c.request_id = r.id AND ${current}) < ?
      ORDER BY r.delivered_at LIMIT 10`,
  ).bind(new Date(now - tuning.rerunMinutes * 60_000).toISOString()).all<{ id: number; delivered_at: string; failed: number }>();
  for (const row of results) {
    if (Number(row.failed) > tuning.retries) continue;
    const runId = await beginRun(env, row.id, 'accept_rerun', `${row.delivered_at}#${row.failed}`, at);
    if (runId === null) continue;
    return [await recheck(env, now, client, runId, row.id)];
  }
  return [];
}

// ---------- cron + metric ----------

/** Cron job 'hub_easy' (ops.ts), before the ops agent. Every class runs even when another throws; the first error is rethrown. */
export async function runHubEasy(env: Env, now: number, deps: { client: OpsClient | null }): Promise<HubEasyReport> {
  const tuning = await loadEasyTuning(env, now);
  const report: HubEasyReport = { grants: [], alerts: [], reruns: [] };
  const errors: unknown[] = [];
  const step = async (cls: string, run: () => Promise<EasyState[]>): Promise<EasyState[]> => {
    if (!tuning.classes.has(cls)) return [];
    try {
      return await run();
    } catch (error) {
      console.error(JSON.stringify({ event: 'hub_easy_class_failed', class: cls, error: String(error).slice(0, 300) }));
      errors.push(error);
      return [];
    }
  };
  report.grants = await step('grant', () => settleGrants(env, now));
  report.alerts = await step('alert_quiet', () => settleQuietAlerts(env, now, tuning));
  report.reruns = await step('accept_rerun', () => rerunAccept(env, now, tuning, deps.client));
  if (report.grants.length + report.alerts.length + report.reruns.length > 0) console.info(JSON.stringify({ event: 'hub_easy', ...report }));
  if (errors.length > 0) throw errors[0];
  return report;
}

export interface HubEasyMetrics {
  days: number; delivered: number; hub_delivered: number; hub_share_pct: number;
  by_class: Record<string, Record<string, number>>; delivered_by: { actor: string; n: number }[];
}

/** Share of deliveries the hub made itself (its ops agent or the easy lane) over the last days, and the lane's runs. */
export async function hubEasyMetrics(env: Env, now: number, days = 7): Promise<HubEasyMetrics> {
  const since = new Date(now - days * 86_400_000).toISOString();
  const hubActors = ['Trợ lý vận hành', HUB_EASY_ACTOR.name];
  const [all, hub, runs, actors] = await Promise.all([
    env.DB.prepare("SELECT COUNT(DISTINCT request_id) AS n FROM events WHERE kind = 'action:deliver' AND created_at >= ?").bind(since).first<{ n: number }>(),
    env.DB.prepare("SELECT COUNT(DISTINCT request_id) AS n FROM events WHERE kind = 'action:deliver' AND created_at >= ? AND actor_kind = 'agent' AND actor IN (?, ?)")
      .bind(since, ...hubActors).first<{ n: number }>(),
    env.DB.prepare('SELECT class, state, COUNT(*) AS n FROM hub_easy_runs WHERE created_at >= ? GROUP BY class, state').bind(since).all<{ class: string; state: string; n: number }>(),
    env.DB.prepare("SELECT actor, COUNT(DISTINCT request_id) AS n FROM events WHERE kind = 'action:deliver' AND created_at >= ? GROUP BY actor ORDER BY n DESC LIMIT 6")
      .bind(since).all<{ actor: string; n: number }>(),
  ]);
  const delivered = Number(all?.n ?? 0);
  const hubDelivered = Number(hub?.n ?? 0);
  const byClass: Record<string, Record<string, number>> = {};
  for (const r of runs.results) byClass[r.class] = { ...(byClass[r.class] ?? {}), [r.state]: Number(r.n) };
  return {
    days, delivered, hub_delivered: hubDelivered, hub_share_pct: delivered ? Math.round((hubDelivered / delivered) * 1000) / 10 : 0,
    by_class: byClass, delivered_by: actors.results.map((a) => ({ actor: a.actor, n: Number(a.n) })),
  };
}
