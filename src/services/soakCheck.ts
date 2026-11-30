import { AppError, forbidden, invalid, nowIso, type Actor, type Env } from '../env';
import { STATUS_LABELS, type Status } from '../shared';
import { APPLIED, eventStmt, stamp, type Ctx } from './context';
import { notify } from './notify';
import { getSetting } from './settings';
import { syncRequestValue } from './valueModel';

/**
 * Soak after delivery (RT-1531). A release gate that soaks (the dl-agent's 2-hour gate before promote) used to keep its
 * request in a scheduled wait for the whole soak, one after another (about 5.8 h over RT-1491/1484/1509). With the setting
 * on, deliver may say "code live, soak running": soak_until + soak_check are recorded as a `soak_started` event of the
 * delivery and the request is handed over at once. The soak is then an after-delivery check: report_soak passed settles it,
 * report_soak failed reopens the request to in_progress, and a soak with no result by soak_until + grace is reopened too
 * (no result is no proof; fail closed). Pending soaks are settled whatever the setting says later.
 *
 * Setting `soak_post_delivery` = {"on": true, "until": ISO instant, "grace_minutes"?: 5-720, "max_hours"?: 1-48}.
 * Default off: no setting, a bad value, "on" not true, or a missing or past `until` (the expiry is required).
 */
export const SOAK_SETTING = 'soak_post_delivery';
export const SOAK_STARTED_EVENT = 'soak_started';
export const SOAK_PASSED_EVENT = 'soak_passed';
export const SOAK_FAILED_EVENT = 'soak_failed';
export const DEFAULT_GRACE_MINUTES = 60;
export const DEFAULT_MAX_HOURS = 24;
const MIN_SOAK_MS = 5 * 60_000;
const CHECK_MIN = 10;
const CHECK_MAX = 500;
const DETAIL_MAX = 1000;
/** Deliveries older than this are not looked at by the sweep (max_hours 48 + grace 12 h, with room). */
const SWEEP_LOOKBACK_MS = 4 * 86_400_000;
const SWEEP_BATCH = 50;
const SETTLED = [SOAK_PASSED_EVENT, SOAK_FAILED_EVENT];
const REOPENABLE: readonly Status[] = ['delivered', 'accepted'];
const DETAIL = /^Soak sau giao tới (\S+): /;

export const SOAK_ACTOR: Actor = { kind: 'agent', id: 'system:soak', name: 'AI hub (soak sau giao)', source: 'mcp' };

export interface SoakRule { on: boolean; until: string; graceMinutes: number; maxHours: number }

const OFF: SoakRule = { on: false, until: '', graceMinutes: DEFAULT_GRACE_MINUTES, maxHours: DEFAULT_MAX_HOURS };

const bounded = (value: unknown, min: number, max: number, fallback: number): number =>
  typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max ? value : fallback;

/** The rule in force from the stored setting; anything unreadable, switched off or expired is off. */
export function soakRule(raw: string, now: number): SoakRule {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return OFF; // empty or not JSON: nothing stored, default off
  }
  if (!parsed || typeof parsed !== 'object') return OFF;
  const { on, until, grace_minutes: grace, max_hours: maxHours } = parsed as Record<string, unknown>;
  const rule: SoakRule = {
    on: false, until: typeof until === 'string' ? until.trim() : '',
    graceMinutes: bounded(grace, 5, 720, DEFAULT_GRACE_MINUTES), maxHours: bounded(maxHours, 1, 48, DEFAULT_MAX_HOURS),
  };
  const end = Date.parse(rule.until);
  return { ...rule, on: on === true && Number.isFinite(end) && end > now };
}

export async function loadSoakRule(env: Env, now: number): Promise<SoakRule> {
  return soakRule(await getSetting(env, SOAK_SETTING), now);
}

export interface SoakInput { soak_until?: string; soak_check?: string }
export interface SoakStart { until: string; check: string }

/** Validates the soak of a deliver; null when the deliver names none. Throws when asked while the rule is off. */
export function parseSoak(input: SoakInput, rule: SoakRule, now: number): SoakStart | null {
  const untilRaw = (input.soak_until ?? '').trim();
  const check = (input.soak_check ?? '').trim();
  if (!untilRaw && !check) return null;
  if (!rule.on) {
    throw invalid(`Soak sau giao đang tắt (setting ${SOAK_SETTING}). Chờ soak bằng set_waiting scheduled rồi mới bàn giao.`, { soak_until: 'Đang tắt.' });
  }
  const at = Date.parse(untilRaw);
  if (!untilRaw || !Number.isFinite(at)) throw invalid('soak_until phải là thời điểm ISO.', { soak_until: 'Thời điểm ISO, ví dụ 2026-11-28T18:30:00+07:00.' });
  if (at < now + MIN_SOAK_MS || at > now + rule.maxHours * 3_600_000) {
    throw invalid(`soak_until phải sau ít nhất 5 phút và trong vòng ${rule.maxHours} giờ tới.`, { soak_until: 'Ngoài khoảng cho phép.' });
  }
  if (check.length < CHECK_MIN || check.length > CHECK_MAX) {
    throw invalid(`soak_check cần ${CHECK_MIN}-${CHECK_MAX} ký tự: soak kiểm gì và ai báo kết quả.`, { soak_check: 'Mô tả soak.' });
  }
  return { until: new Date(at).toISOString(), check };
}

export function soakDetail(start: SoakStart): string {
  return `Soak sau giao tới ${start.until}: ${start.check}`;
}

/** The soak end written in a soak_started event; '' when the detail is not one. */
export function soakUntilOf(detail: string): string {
  const until = DETAIL.exec(detail)?.[1] ?? '';
  return Number.isFinite(Date.parse(until)) ? until : '';
}

/** Deliver (workflow.ts): the soak_started event to record with the delivery, or null. */
export async function deliverSoakEvent(env: Env, input: SoakInput, now: number): Promise<{ kind: string; detail: string } | null> {
  if (!(input.soak_until ?? '').trim() && !(input.soak_check ?? '').trim()) return null; // no setting read for a plain deliver
  const start = parseSoak(input, await loadSoakRule(env, now), now);
  return start ? { kind: SOAK_STARTED_EVENT, detail: soakDetail(start) } : null;
}

interface OpenSoak { id: number; status: Status; detail: string }

/** Open soaks: the latest delivery carries a soak_started event and no result was recorded since that delivery. */
const OPEN_SQL = `SELECT r.id, r.status, e.detail FROM requests r
  JOIN events e ON e.request_id = r.id AND e.kind = ? AND e.created_at = r.delivered_at
  WHERE r.status IN ('delivered', 'accepted') AND r.delivered_at >= ?
    AND NOT EXISTS (SELECT 1 FROM events s WHERE s.request_id = r.id AND s.kind IN (?, ?) AND s.created_at >= r.delivered_at)`;

async function openSoak(env: Env, requestId: number): Promise<OpenSoak | null> {
  return env.DB.prepare(`${OPEN_SQL} AND r.id = ? ORDER BY e.id DESC LIMIT 1`)
    .bind(SOAK_STARTED_EVENT, '', ...SETTLED, requestId).first<OpenSoak>();
}

export interface SoakOutcome { request_id: number; result: 'passed' | 'failed'; reopened: boolean }

/**
 * Sends a delivered or accepted request back to in_progress because its soak failed: the team works on it again without
 * a new approval (same scope, the hand-over check failed). Returns false when the status moved on meanwhile.
 */
async function reopenForSoak(ctx: Ctx, soak: OpenSoak, reason: string): Promise<boolean> {
  const at = stamp();
  const db = ctx.env.DB;
  const detail = reason.slice(0, DETAIL_MAX);
  const results = await db.batch([
    db.prepare(
      `UPDATE requests SET status = 'in_progress', updated_at = ?, closed_at = NULL, waiting_on = '', waiting_note = '',
         waiting_until = '', waiting_options = '', waiting_blocked_by = NULL,
         audit = CASE WHEN audit = 'pending' THEN 'failed' ELSE audit END
       WHERE id = ? AND status = ?`,
    ).bind(at, soak.id, soak.status),
    eventStmt(ctx, soak.id, SOAK_FAILED_EVENT, detail, at, true),
    eventStmt(ctx, soak.id, 'action:reopen', `${STATUS_LABELS[soak.status]} → ${STATUS_LABELS.in_progress} (soak sau giao không đạt)`, at, true),
    db.prepare(
      `INSERT INTO comments (request_id, author, author_kind, body, internal, source, kind, created_at)
       SELECT ?, ?, ?, ?, 0, ?, 'comment', ? WHERE ${APPLIED}`,
    ).bind(soak.id, ctx.actor.name, ctx.actor.kind, `Soak sau giao không đạt, yêu cầu được mở lại để làm tiếp: ${detail}`,
      ctx.actor.source, at, soak.id, at),
  ]);
  if ((results[0]?.meta.changes ?? 0) === 0) return false;
  if (soak.status === 'accepted') await syncRequestValue(ctx.env, soak.id, false);
  notify(ctx, soak.id, `Soak sau giao không đạt → ${STATUS_LABELS.in_progress}`, detail);
  return true;
}

/** report_soak: the result of a delivery's soak. Passed settles it; failed reopens the request. */
export async function reportSoak(ctx: Ctx, requestId: number, passed: boolean, detail: string): Promise<SoakOutcome> {
  if (ctx.actor.kind !== 'owner' && ctx.actor.kind !== 'agent') throw forbidden();
  const text = detail.trim();
  if (text.length < CHECK_MIN) throw invalid(`detail cần ít nhất ${CHECK_MIN} ký tự: đã thấy gì ở soak.`, { detail: 'Mô tả kết quả.' });
  const soak = await openSoak(ctx.env, requestId);
  if (!soak) throw new AppError(409, 'NO_OPEN_SOAK', 'Yêu cầu không có soak sau giao nào đang chờ kết quả.');
  if (passed) {
    await eventStmt(ctx, requestId, SOAK_PASSED_EVENT, text.slice(0, DETAIL_MAX), nowIso()).run();
    return { request_id: requestId, result: 'passed', reopened: false };
  }
  const reopened = await reopenForSoak(ctx, soak, text);
  if (!reopened) await eventStmt(ctx, requestId, SOAK_FAILED_EVENT, `${text.slice(0, DETAIL_MAX - 60)} (không mở lại: trạng thái vừa đổi)`, nowIso()).run();
  return { request_id: requestId, result: 'failed', reopened };
}

/** Cron (ops.ts): soaks with no result by soak_until + grace are failed and their requests reopened; returns those ids. */
export async function runSoakSweep(env: Env, now = Date.now()): Promise<number[]> {
  const rule = await loadSoakRule(env, now);
  const since = new Date(now - SWEEP_LOOKBACK_MS).toISOString();
  const rows = (await env.DB.prepare(`${OPEN_SQL} ORDER BY r.id LIMIT ${SWEEP_BATCH}`)
    .bind(SOAK_STARTED_EVENT, since, ...SETTLED).all<OpenSoak>()).results;
  const ctx: Ctx = { env, actor: SOAK_ACTOR, defer: (work) => { void work.catch((e: unknown) => console.error(JSON.stringify({ event: 'soak_defer_failed', error: String(e) }))); } };
  const reopened: number[] = [];
  for (const soak of rows) {
    const until = soakUntilOf(soak.detail);
    const due = until ? Date.parse(until) + rule.graceMinutes * 60_000 : 0; // an unreadable soak end is due at once
    if (due > now) continue;
    const reason = until
      ? `Không có kết quả soak (report_soak) trước ${new Date(due).toISOString()} (soak tới ${until}, thêm ${rule.graceMinutes} phút).`
      : 'Không đọc được thời điểm kết thúc soak.';
    if (await reopenForSoak(ctx, soak, reason)) reopened.push(soak.id);
  }
  return reopened;
}
