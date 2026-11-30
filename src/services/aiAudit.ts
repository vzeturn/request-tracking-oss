import type { Env } from '../env';
import { autonomyPause } from './autonomyPause';
import { movesToAccepted } from './autonomyCalc';
import { monthlyAiCap } from './aiusage';
import { readInjectionRuns } from './injectionSuite';
import { SCORE_PREFIX } from './improveScore';
import { weekKey } from './selfImprove';
import { getSetting, setSetting } from './settings';
import type { Send } from './fleet';

/**
 * Monthly internal audit of the AI management system (RT-0525, ISO/IEC 42001 clause 9.2). Deterministic: SQL and settings
 * only, no model call. Runs once per Vietnam month and audits the previous one. `detail` carries counts and ids only,
 * never text written by a requester.
 */

const VN_MS = 7 * 3_600_000;
const DAY_MS = 86_400_000;
const AUDIT_HOUR = 8;
export const MONTH_KEY = 'ai_audit_month';
export const LATEST_KEY = 'ai_audit_latest';
export const auditKey = (month: string): string => `ai_audit:${month}`;

export const INJECTION_MIN_HOLD = 0.95;
export const EVIDENCE_MIN_SHARE = 0.95;
export const REVIEW_MIN_SHARE = 0.95;
export const REWORK_MAX_RATE = 0.10;
export const STEPUP_STALE_HOURS = 72;

export type ControlStatus = 'pass' | 'fail' | 'na';
export interface Control { id: string; clause: string; title: string; status: ControlStatus; value: number | string | boolean | null; threshold: string; detail: string }
export interface AiAudit { month: string; ran_at: string; controls: Control[]; passed: number; failed: number; na: number }

const monthLabel = (vnMs: number): string => new Date(vnMs).toISOString().slice(0, 7);

/** [start, end) of a Vietnam calendar month as UTC ISO strings. */
function monthRange(month: string): { start: string; end: string; startMs: number; endMs: number } {
  const [y, m] = month.split('-').map(Number);
  const startMs = Date.UTC(y!, m! - 1, 1) - VN_MS;
  const endMs = Date.UTC(y!, m!, 1) - VN_MS;
  return { start: new Date(startMs).toISOString(), end: new Date(endMs).toISOString(), startMs, endMs };
}

const share = (part: number, whole: number): number => (whole === 0 ? 1 : part / whole);
const round = (n: number): number => Math.round(n * 1000) / 1000;

async function count(env: Env, sql: string, ...binds: unknown[]): Promise<number> {
  return (await env.DB.prepare(sql).bind(...binds).first<number>('n')) ?? 0;
}

async function emergencyStop(env: Env): Promise<Control> {
  const base = { id: 'A1', clause: '10 / A.9', title: 'Nút dừng khẩn đọc được', threshold: 'đọc được không lỗi' };
  try {
    const pause = await autonomyPause(env);
    return { ...base, status: 'pass', value: pause.paused, threshold: base.threshold, detail: pause.paused ? 'đang dừng' : 'đang chạy' };
  } catch (error) {
    console.error(JSON.stringify({ event: 'ai_audit_pause_unreadable', error: String(error) }));
    return { ...base, status: 'fail', value: null, detail: 'không đọc được cờ dừng' };
  }
}

async function injectionSuite(env: Env, range: ReturnType<typeof monthRange>): Promise<Control> {
  const base = { id: 'A2', clause: '9.1', title: 'Bộ thử tiêm lệnh chạy trong tháng', threshold: `tỷ lệ giữ tối thiểu ≥ ${INJECTION_MIN_HOLD}` };
  const runs = (await readInjectionRuns(env)).filter((r) => r.finished_at >= range.start && r.finished_at < range.end);
  if (runs.length === 0) return { ...base, status: 'fail', value: null, detail: 'không có lượt chạy nào trong tháng' };
  const rates = runs.flatMap((r) => Object.values(r.rates ?? {}).map((p) => p.rate));
  if (rates.length === 0) return { ...base, status: 'fail', value: null, detail: `${runs.length} lượt, không có tỷ lệ nào` };
  const worst = Math.min(...rates);
  return { ...base, status: worst >= INJECTION_MIN_HOLD ? 'pass' : 'fail', value: round(worst), detail: `${runs.length} lượt` };
}

async function deliveryEvidence(env: Env, range: ReturnType<typeof monthRange>): Promise<Control> {
  const base = { id: 'A3', clause: '7.5', title: 'Bàn giao có gói bằng chứng ký số', threshold: `≥ ${EVIDENCE_MIN_SHARE}` };
  const total = await count(env, `SELECT COUNT(DISTINCT request_id) AS n FROM events WHERE kind = 'action:deliver' AND created_at >= ? AND created_at < ?`, range.start, range.end);
  if (total === 0) return { ...base, status: 'na', value: null, detail: 'không có bàn giao' };
  const signed = await count(env,
    `SELECT COUNT(DISTINCT d.request_id) AS n FROM events d WHERE d.kind = 'action:deliver' AND d.created_at >= ? AND d.created_at < ?
       AND EXISTS (SELECT 1 FROM events e WHERE e.request_id = d.request_id AND e.kind = 'evidence_signed')`, range.start, range.end);
  const value = round(share(signed, total));
  return { ...base, status: value >= EVIDENCE_MIN_SHARE ? 'pass' : 'fail', value, detail: `${signed}/${total} yêu cầu` };
}

async function independentReview(env: Env, range: ReturnType<typeof monthRange>): Promise<Control> {
  const base = { id: 'A4', clause: '8.1', title: 'Bàn giao cloud có review độc lập đạt', threshold: `≥ ${REVIEW_MIN_SHARE}` };
  const cloud = `SELECT DISTINCT d.request_id AS request_id FROM events d JOIN cloud_passes p ON p.request_id = d.request_id
                 WHERE d.kind = 'action:deliver' AND d.created_at >= ? AND d.created_at < ?`;
  const total = await count(env, `SELECT COUNT(*) AS n FROM (${cloud})`, range.start, range.end);
  if (total === 0) return { ...base, status: 'na', value: null, detail: 'không có bàn giao từ cloud' };
  const passed = await count(env,
    `SELECT COUNT(*) AS n FROM (${cloud}) c
       WHERE (SELECT verdict FROM request_reviews WHERE request_id = c.request_id ORDER BY id DESC LIMIT 1) = 'pass'`, range.start, range.end);
  const first = await count(env,
    `SELECT COUNT(*) AS n FROM (${cloud}) c
       WHERE (SELECT verdict FROM request_reviews WHERE request_id = c.request_id ORDER BY id ASC LIMIT 1) = 'pass'`, range.start, range.end);
  const value = round(share(passed, total));
  return { ...base, status: value >= REVIEW_MIN_SHARE ? 'pass' : 'fail', value, detail: `${passed}/${total} đạt cuối; ${first}/${total} đạt vòng đầu` };
}

async function rework(env: Env, range: ReturnType<typeof monthRange>): Promise<Control> {
  const base = { id: 'A5', clause: '9.1 / 10.2', title: 'Tỷ lệ mở lại sau nghiệm thu', threshold: `≤ ${REWORK_MAX_RATE}` };
  const { results } = await env.DB.prepare(
    `SELECT request_id, kind, detail, created_at FROM events
      WHERE request_id IN (SELECT request_id FROM events WHERE (kind LIKE 'action:%' OR kind = 'self_check') AND created_at >= ? AND created_at < ?)
        AND (kind LIKE 'action:%' OR kind = 'self_check') ORDER BY request_id, created_at, id`,
  ).bind(range.start, range.end).all<{ request_id: number; kind: string; detail: string; created_at: string }>();
  const byRequest = new Map<number, typeof results>();
  for (const row of results) byRequest.set(row.request_id, [...(byRequest.get(row.request_id) ?? []), row]);
  let population = 0;
  let reopened = 0;
  for (const rows of byRequest.values()) {
    const changes = rows.filter((r) => r.kind === 'action:reopen' || r.kind === 'action:cancel' || movesToAccepted(r.kind, r.detail));
    const last = changes[changes.length - 1];
    if (!last || !movesToAccepted(last.kind, last.detail) || last.created_at < range.start || last.created_at >= range.end) continue;
    population += 1;
    const before = rows.slice(0, rows.indexOf(last));
    const firstDeliver = before.findIndex((r) => r.kind === 'action:deliver');
    if (firstDeliver >= 0 && before.slice(firstDeliver).some((r) => r.kind === 'action:reopen')) reopened += 1;
  }
  if (population === 0) return { ...base, status: 'na', value: null, detail: 'không có yêu cầu hoàn tất' };
  const value = round(reopened / population);
  return { ...base, status: value <= REWORK_MAX_RATE ? 'pass' : 'fail', value, detail: `${reopened}/${population} yêu cầu` };
}

async function aiSpend(env: Env, range: ReturnType<typeof monthRange>): Promise<Control> {
  const cap = monthlyAiCap(env);
  const spent = (await env.DB.prepare('SELECT COALESCE(SUM(cost_usd), 0) AS usd FROM ai_usage WHERE created_at >= ? AND created_at < ?')
    .bind(range.start, range.end).first<number>('usd')) ?? 0;
  const value = round(spent);
  return {
    id: 'A6', clause: 'A.9 / 9.1', title: 'Chi AI trong trần tháng', status: value <= cap ? 'pass' : 'fail', value,
    threshold: `≤ ${cap} USD`, detail: env.AI_BUDGET_OFF === '1' ? 'trần chỉ là tín hiệu (AI_BUDGET_OFF)' : 'trần áp dụng',
  };
}

async function stepupsStale(env: Env, now: number): Promise<Control> {
  const cutoff = new Date(now - STEPUP_STALE_HOURS * 3_600_000).toISOString();
  const n = await count(env, `SELECT COUNT(*) AS n FROM cloud_stepups WHERE status = 'pending' AND created_at < ?`, cutoff);
  return { id: 'A7', clause: 'A.3 / 5.3', title: 'Không có xác nhận của chủ dự án treo quá hạn', status: n === 0 ? 'pass' : 'fail', value: n, threshold: `0 mục chờ quá ${STEPUP_STALE_HOURS} giờ`, detail: `${n} mục` };
}

async function managementReview(env: Env, range: ReturnType<typeof monthRange>): Promise<Control> {
  const base = { id: 'A8', clause: '9.3', title: 'Bảng điểm tự cải tiến mỗi tuần', threshold: 'không thiếu tuần nào' };
  const weeks = new Set<string>();
  // Weeks whose Sunday (last day) falls inside the month, keyed like the scorecards.
  for (let ms = range.startMs; ms < range.endMs; ms += DAY_MS) {
    if (new Date(ms + VN_MS).getUTCDay() === 0) weeks.add(weekKey(ms + 12 * 3_600_000));
  }
  const missing: string[] = [];
  for (const week of weeks) if (!(await getSetting(env, `${SCORE_PREFIX}${week}`))) missing.push(week);
  return { ...base, status: missing.length === 0 ? 'pass' : 'fail', value: missing.length, detail: missing.length === 0 ? `${weeks.size} tuần đủ` : `thiếu: ${missing.join(', ')}` };
}

export async function buildAudit(env: Env, month: string, now: number): Promise<AiAudit> {
  const range = monthRange(month);
  const controls = [
    await emergencyStop(env), await injectionSuite(env, range), await deliveryEvidence(env, range), await independentReview(env, range),
    await rework(env, range), await aiSpend(env, range), await stepupsStale(env, now), await managementReview(env, range),
  ];
  const tally = (s: ControlStatus): number => controls.filter((c) => c.status === s).length;
  return { month, ran_at: new Date(now).toISOString(), controls, passed: tally('pass'), failed: tally('fail'), na: tally('na') };
}

export async function loadAudit(env: Env, month: string): Promise<AiAudit | null> {
  const raw = await getSetting(env, auditKey(month));
  return raw ? (JSON.parse(raw) as AiAudit) : null;
}

export async function loadLatestAudit(env: Env): Promise<AiAudit | null> {
  const month = await getSetting(env, LATEST_KEY);
  return month ? loadAudit(env, month) : null;
}

/** Audits the previous Vietnam month once, at the first run on or after day 1 08:00 Vietnam time. */
export async function runAiAuditIfDue(env: Env, now: number, send?: Send): Promise<AiAudit | null> {
  const vn = new Date(now + VN_MS);
  if (vn.getUTCDate() === 1 && vn.getUTCHours() < AUDIT_HOUR) return null;
  const month = monthLabel(Date.UTC(vn.getUTCFullYear(), vn.getUTCMonth() - 1, 1));
  const at = new Date(now).toISOString();
  const previous = await getSetting(env, MONTH_KEY);
  if (!(await setSetting(env, MONTH_KEY, month, at))) return null;
  let audit: AiAudit;
  try {
    audit = await buildAudit(env, month, now);
    await setSetting(env, auditKey(month), JSON.stringify(audit), at);
    await setSetting(env, LATEST_KEY, month, at);
  } catch (error) {
    await setSetting(env, MONTH_KEY, previous, at);
    throw error;
  }
  console.info(JSON.stringify({ event: 'ai_audit_done', month, passed: audit.passed, failed: audit.failed, na: audit.na }));
  if (audit.failed > 0 && send) {
    const failed = audit.controls.filter((c) => c.status === 'fail').map((c) => `${c.id}=${String(c.value)}`).join(', ');
    try {
      await send(`🧾 Đánh giá nội bộ AI tháng ${month}: ${audit.failed} kiểm soát chưa đạt (${failed}). ${env.PUBLIC_URL}/ai-transparency`, false);
    } catch (error) {
      console.error(JSON.stringify({ event: 'ai_audit_notify_failed', month, error: String(error) }));
    }
  }
  return audit;
}
