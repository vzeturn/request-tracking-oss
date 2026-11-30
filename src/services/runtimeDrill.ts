import type { Actor, Env } from '../env';
import { requestCode } from '../shared';
import { systemCtx } from './aiLoop';
import { createRequest } from './requests';
import { countAttempt } from './sessionRuntime';

/**
 * Weekly drill of the fallback runtime (RT-0508, ADR 0077). Once a week the hub files a tiny request only a watcher
 * machine may take (requires_imac, so neither the cloud nor the ops agent settles it) and records whether a machine
 * session finished it, and how long it took. A fallback that is never exercised is not a fallback.
 */

export const DRILL_EVERY_MS = 7 * 86_400_000;
/** A drill no machine finished this long after it was filed has failed (the iMac may sleep overnight). */
export const DRILL_TIMEOUT_MS = 12 * 3600_000;
export const DRILL_PROJECT = 'request-tracking';
const DRILLER: Actor = { kind: 'agent', id: 'system:runtime-drill', name: 'Trợ lý AI (chạy thử dự phòng)', source: 'mcp' };
const DONE = ['delivered', 'accepted'];
const DEAD = ['rejected', 'cancelled'];

export const drillDescription = (): string => [
  'Việc chạy thử tự động đường dự phòng của phiên AI (RT-0508): phiên trên máy theo watcher phải nhận và làm xong được việc này.',
  'Phiên nhận việc chỉ cần: start_work, rồi deliver với solution "Chạy thử đường dự phòng", result "Phiên trên máy nhận và làm xong việc thử"',
  'và verification ghi tên máy + thời điểm nhận việc. Không sửa mã, không commit, không deploy.',
].join(' ');

interface OpenDrill { id: number; request_id: number | null; started_at: string; status: string | null; delivered_at: string | null }

export interface DrillRun { settled: { id: number; outcome: 'ok' | 'failed' }[]; filed: number | null }

async function settle(env: Env, drill: OpenDrill, now: number): Promise<'ok' | 'failed' | null> {
  const started = Date.parse(drill.started_at);
  let outcome: 'ok' | 'failed' | null = null;
  let detail = '';
  let latency: number | null = null;
  if (drill.status && DONE.includes(drill.status)) {
    outcome = 'ok';
    const done = Date.parse(drill.delivered_at ?? '') || now;
    latency = Math.round((done - started) / 6_000) / 10;
    detail = `máy làm xong sau ${latency} phút`;
  } else if (!drill.status || DEAD.includes(drill.status)) {
    outcome = 'failed';
    detail = drill.status ? `yêu cầu bị ${drill.status}` : 'không còn yêu cầu chạy thử';
  } else if (now - started > DRILL_TIMEOUT_MS) {
    outcome = 'failed';
    detail = `quá ${DRILL_TIMEOUT_MS / 3600_000} giờ chưa phiên máy nào làm xong (trạng thái ${drill.status})`;
  }
  if (!outcome) return null;
  await env.DB.prepare("UPDATE runtime_drills SET outcome = ?, finished_at = ?, latency_min = ?, detail = ? WHERE id = ? AND outcome = ''")
    .bind(outcome, new Date(now).toISOString(), latency, detail, drill.id).run();
  await countAttempt(env, 'machine', outcome === 'ok', now);
  console[outcome === 'ok' ? 'info' : 'error'](JSON.stringify({
    event: 'runtime_drill_settled', runtime: 'machine', request: drill.request_id ? requestCode(drill.request_id) : null, outcome, detail,
  }));
  return outcome;
}

/** Cron entry: settles the open drill, and files a new one when the last was a week ago. */
export async function runRuntimeDrill(env: Env, now: number): Promise<DrillRun> {
  const run: DrillRun = { settled: [], filed: null };
  const { results: open } = await env.DB.prepare(
    `SELECT d.id, d.request_id, d.started_at, r.status, r.delivered_at FROM runtime_drills d
       LEFT JOIN requests r ON r.id = d.request_id WHERE d.outcome = '' ORDER BY d.id`,
  ).all<OpenDrill>();
  let stillOpen = false;
  for (const drill of open) {
    const outcome = await settle(env, drill, now);
    if (outcome) run.settled.push({ id: drill.id, outcome });
    else stillOpen = true;
  }
  if (stillOpen) return run;
  const last = await env.DB.prepare('SELECT MAX(started_at) AS at FROM runtime_drills').first<{ at: string | null }>();
  if (last?.at && now - Date.parse(last.at) < DRILL_EVERY_MS) return run;
  run.filed = await fileDrill(env, now);
  return run;
}

/** Files the drill request and its record; returns the request id. */
export async function fileDrill(env: Env, now: number): Promise<number> {
  const pending: Promise<unknown>[] = [];
  const day = new Date(now + 7 * 3600_000).toISOString().slice(0, 10);
  const created = await createRequest(systemCtx(env, DRILLER, pending), {
    project_id: DRILL_PROJECT, type: 'question', priority: 'normal',
    title: `Chạy thử đường dự phòng phiên AI trên máy (${day})`,
    description: drillDescription(),
    acceptance_criteria: 'Một phiên trên máy theo watcher nhận việc và deliver được.',
  }, { origin: 'ai_grant', originKey: `runtime-drill-${day}`, requiresImac: true, approveNow: true });
  await Promise.allSettled(pending);
  await env.DB.prepare("INSERT INTO runtime_drills (runtime, request_id, started_at) VALUES ('machine', ?, ?)")
    .bind(created.id, new Date(now).toISOString()).run();
  console.info(JSON.stringify({ event: 'runtime_drill_filed', runtime: 'machine', request: requestCode(created.id) }));
  return created.id;
}
