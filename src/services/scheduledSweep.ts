import { nowIso, type Actor, type Env } from '../env';
import { requestCode } from '../shared';
import { eventStmt, type Ctx } from './context';
import { publishEvent } from './eventBus';
import { DEFAULT_TUNING, loadTuning } from './dispatchTuning';

/**
 * RT-0879: a request scheduled to resume later because it waits on other requests ("Chờ RT-0830/0826 xong") goes on as
 * soon as all of those are finished, instead of sleeping until its date. The sweep reads only the wait note; a note that
 * names no request, or names one still open, keeps its schedule.
 */

const SWEEPER: Actor = { kind: 'agent', id: 'system:scheduled-sweep', name: 'AI hub (rà lịch chờ)', source: 'mcp' };
export const EARLY_RESUME_EVENT = 'early_resume';
const FINISHED = new Set(['delivered', 'accepted', 'cancelled', 'rejected']);
/**
 * RT-0897: a session that schedules its own work for later ("sẽ tách thành 3 việc", "làm lần lượt", "lượt sau") waits
 * on nobody. Such a schedule is due at once: the work is split or continued now, never parked for hours.
 */
const DEFERRAL = /(tách\s+(thành|ra|việc|nhỏ)|\[tách việc\]|lần lượt|lượt\s+(này|sau|tới|tiếp)|phiên\s+(sau|tới|tiếp)|làm tiếp\s+(phần|ở|sau)|phần còn lại|để sau|hết\s+(thời gian|lượt)|tiếp tục\s+(với|phần|làm)|next\s+(pass|session|turn)|continue\s+(with|on)|split\s+(into|the work)|one at a time)/iu;
/** How soon a self-deferral is due instead, by default; live: dispatch_tuning.self_deferral_due_minutes. */
export const DEFERRAL_DUE_MS = DEFAULT_TUNING.self_deferral_due_minutes * 60_000;
export const DEFERRAL_PULLED_EVENT = 'deferral_pulled';

/**
 * Whether a scheduled-wait note only postpones the session's own work (no other request, no real machine awaited). The
 * request's own code does not count as a wait ("phiên sau kiểm tổng thể và deliver RT-0825" on RT-0825 itself).
 */
export function isSelfDeferral(note: string, selfId?: number): boolean {
  const text = note.trim();
  if (text.startsWith('[cần iMac]') || !DEFERRAL.test(text)) return false;
  return referencedRequests(text).every((id) => id === selfId);
}

/** A wait due within this margin resumes on its own soon enough. */
const MARGIN_MS = 10 * 60_000;
const MAX_RANGE = 30;
const WAIT_WORDS = /(chờ|wait|sau khi|xong|tách thành|yêu cầu con|rt con)/i;
/** A group starts with an RT code ("RT-0830", "RT 0830", "RT con 0755") and goes on with listed codes or ranges. */
const GROUP = /\bRT(?:-|\s+(?:con\s+)?)?(\d{3,4})((?:\s*(?:\.\.|–|-|đến|,|\/|và)\s*(?:RT-?)?\d{3,4}\b)*)/giu;
const LINK = /(\.\.|–|-|đến|,|\/|và)\s*(?:RT-?)?(\d{3,4})/giu;
const RANGE_OPS = new Set(['..', '–', '-', 'đến']);

/** The request ids a wait note names; empty when the note is not a wait on other requests. */
export function referencedRequests(note: string): number[] {
  if (!WAIT_WORDS.test(note)) return [];
  const ids = new Set<number>();
  for (const group of note.matchAll(GROUP)) {
    const found = [Number(group[1])];
    let broken = false;
    for (const link of (group[2] ?? '').matchAll(LINK)) {
      const next = Number(link[2]);
      const prev = found[found.length - 1] ?? next;
      if (RANGE_OPS.has(link[1] ?? '')) {
        if (next <= prev || next - prev > MAX_RANGE) { broken = true; break; }
        for (let id = prev + 1; id <= next; id += 1) found.push(id);
      } else {
        found.push(next);
      }
    }
    if (!broken) for (const id of found) if (id > 0) ids.add(id);
  }
  return [...ids];
}

interface Scheduled { id: number; waiting_note: string; waiting_until: string }

/** Resumes scheduled waits whose named requests are all finished; returns the ids it resumed. */
export async function runScheduledSweep(env: Env, now = Date.now()): Promise<number[]> {
  const horizon = new Date(now + MARGIN_MS).toISOString();
  const rows = (await env.DB.prepare(
    `SELECT id, waiting_note, waiting_until FROM requests
      WHERE status = 'in_progress' AND waiting_on = 'scheduled' AND waiting_until > ? LIMIT 200`,
  ).bind(horizon).all<Scheduled>()).results;
  const ctx: Ctx = { env, actor: SWEEPER, defer: () => undefined };
  const resumed: number[] = [];
  const { self_deferral_guard: guard } = await loadTuning(env);
  for (const row of rows) {
    if (guard && isSelfDeferral(row.waiting_note, row.id)) {
      if (await pullDeferral(env, ctx, row)) resumed.push(row.id);
      continue;
    }
    const refs = referencedRequests(row.waiting_note).filter((id) => id !== row.id);
    if (refs.length === 0) continue;
    const marks = refs.map(() => '?').join(',');
    const found = (await env.DB.prepare(`SELECT id, status FROM requests WHERE id IN (${marks})`).bind(...refs)
      .all<{ id: number; status: string }>()).results;
    if (found.length !== refs.length || !found.every((r) => FINISHED.has(r.status))) continue;
    const at = nowIso();
    const codes = refs.map(requestCode).join(', ');
    const done = await env.DB.prepare(
      `UPDATE requests SET waiting_until = ?, updated_at = ?
        WHERE id = ? AND status = 'in_progress' AND waiting_on = 'scheduled' AND waiting_until = ?`,
    ).bind(at, at, row.id, row.waiting_until).run();
    if ((done.meta.changes ?? 0) === 0) continue;
    await eventStmt(ctx, row.id, EARLY_RESUME_EVENT, `Làm tiếp ngay thay vì chờ đến ${row.waiting_until}: ${codes} đã xong.`, at).run();
    resumed.push(row.id);
    console.info(JSON.stringify({ event: 'scheduled_early_resume', request: requestCode(row.id), refs: codes }));
    await publishEvent(env, 'answered', row.id, at);
  }
  return resumed;
}

/** Makes a self-deferral due now (RT-0897); false when the wait changed meanwhile. */
async function pullDeferral(env: Env, ctx: Ctx, row: Scheduled): Promise<boolean> {
  const at = nowIso();
  const done = await env.DB.prepare(
    `UPDATE requests SET waiting_until = ?, updated_at = ?
      WHERE id = ? AND status = 'in_progress' AND waiting_on = 'scheduled' AND waiting_until = ?`,
  ).bind(at, at, row.id, row.waiting_until).run();
  if ((done.meta.changes ?? 0) === 0) return false;
  await eventStmt(ctx, row.id, DEFERRAL_PULLED_EVENT,
    `Làm tiếp ngay thay vì chờ đến ${row.waiting_until}: lịch chỉ hoãn việc của chính phiên, không chờ ai (RT-0897).`, at).run();
  console.info(JSON.stringify({ event: 'scheduled_deferral_pulled', request: requestCode(row.id), was: row.waiting_until }));
  await publishEvent(env, 'answered', row.id, at);
  return true;
}
