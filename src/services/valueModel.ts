import type { Env } from '../env';
import { getSetting, setSetting } from './settings';
import {
  PRIORITIES, PRIORITY_LABELS, STATUS_LABELS, TERMINAL_STATUSES, TYPE_LABELS,
  type Priority, type RequestType, type Status,
} from '../shared';

/**
 * Value of a closed request (RT-0524, ADR 0098): hours saved, incidents avoided and revenue protected, next to what the
 * work cost. Deterministic and transparent: no AI, only fields the request already stores, one constant table, and a
 * `method` text that writes the calculation out with every number used, so anyone can redo it by hand.
 * docs/METRICS.md "Value per request" holds the same table and the SQL twin.
 */

export const VALUE_MODEL_VERSION = 1;

export const VALUE_CONSTANTS = {
  /** Hours assumed when a request has no estimate, by type. */
  default_hours: { bug: 3, change: 2, feature: 6, ui: 3, report: 2, integration: 8, data: 2, question: 0.5 } as Record<RequestType, number>,
  /** Share of the estimated work the hub's autonomous flow took off a person (triage, plan, code, check, deliver). */
  automation_share: 0.6,
  /** Each reopen before the final close lowers every figure by this share, counted at most `max_reopens` times. */
  reopen_penalty: 0.25,
  max_reopens: 2,
  /** Incidents avoided: a bug that is an incident (priority high/urgent or severity critical/blocker) counts 1. */
  incident_weight: 1,
  /** Any other bug counts this much: a defect that would likely have grown into an incident. */
  bug_weight: 0.3,
  /** Revenue at risk per incident, by effective priority (VND). Severity blocker lifts to urgent, critical to high. */
  revenue_at_risk_vnd: { low: 300_000, normal: 1_000_000, high: 5_000_000, urgent: 10_000_000 } as Record<Priority, number>,
  /** Delivered within this many hours of filing: the whole revenue at risk is protected. */
  fast_fix_hours: 24,
  /** After the fast window the protected share falls linearly over this many hours down to `floor_share`. */
  decay_hours: 168,
  floor_share: 0.25,
} as const;

export interface ValueInput {
  status: Status;
  type: string;
  priority: string;
  severity: string | null;
  estimate_hours: number | null;
  created_at: string;
  delivered_at: string | null;
  closed_at: string | null;
  /** Number of `action:reopen` events on the request. */
  reopens: number;
}

export interface RequestValue {
  model_version: number;
  hours_saved: number;
  incidents_avoided: number;
  revenue_protected_vnd: number;
  /** The calculation in Vietnamese, every input and constant written out. */
  method: string;
}

const HOUR = 3600_000;
const round2 = (n: number): number => Math.round(n * 100) / 100;
const roundVnd = (n: number): number => Math.round(n / 1000) * 1000;

/** Vietnamese number format without Intl (deterministic everywhere): 1.234.567 and 0,6. */
export function viNumber(n: number): string {
  const [int, frac] = String(round2(Math.abs(n))).split('.');
  const grouped = int!.replace(/\B(?=(\d{3})+(?!\d))/g, '.');
  return `${n < 0 ? '-' : ''}${grouped}${frac ? `,${frac}` : ''}`;
}
export const viVnd = (n: number): string => `${viNumber(n)} ₫`;

const isPriority = (p: string): p is Priority => (PRIORITIES as readonly string[]).includes(p);

/** Priority after severity: blocker counts as urgent, critical as at least high. */
function effectivePriority(priority: string, severity: string | null): Priority {
  const own: Priority = isPriority(priority) ? priority : 'normal';
  if (severity === 'blocker') return 'urgent';
  if (severity === 'critical' && PRIORITIES.indexOf(own) < PRIORITIES.indexOf('high')) return 'high';
  return own;
}

export const isIncident = (type: string, priority: string, severity: string | null): boolean =>
  type === 'bug' && (['high', 'urgent'].includes(priority) || ['critical', 'blocker'].includes(severity ?? ''));

/** The pure model: one request's stored fields in, its value and the written calculation out. */
export function computeValue(input: ValueInput): RequestValue {
  const c = VALUE_CONSTANTS;
  const version = `mô hình v${VALUE_MODEL_VERSION}, hằng số ở ADR 0098`;
  if (input.status !== 'accepted') {
    return {
      model_version: VALUE_MODEL_VERSION, hours_saved: 0, incidents_avoided: 0, revenue_protected_vnd: 0,
      method: `Yêu cầu kết thúc ở trạng thái "${STATUS_LABELS[input.status] ?? input.status}", không bàn giao nên không tính giá trị: 0 giờ, 0 sự cố, 0 ₫ (${version}).`,
    };
  }
  const type = (input.type in c.default_hours ? input.type : 'change') as RequestType;
  const hasEstimate = typeof input.estimate_hours === 'number' && input.estimate_hours > 0;
  const baseHours = hasEstimate ? input.estimate_hours! : c.default_hours[type];
  const reopens = Math.max(0, Math.floor(input.reopens));
  const counted = Math.min(reopens, c.max_reopens);
  const quality = 1 - c.reopen_penalty * counted;
  const qualityText = reopens === 0
    ? 'hệ số mở lại 1 (không mở lại lần nào)'
    : `hệ số mở lại ${viNumber(quality)} (mở lại ${reopens} lần, trừ ${viNumber(c.reopen_penalty)} mỗi lần, tối đa ${c.max_reopens} lần)`;
  const hours = round2(baseHours * c.automation_share * quality);
  const lines = [
    `Giờ tiết kiệm = ${viNumber(baseHours)} giờ ${hasEstimate ? 'ước lượng' : `mặc định của loại "${TYPE_LABELS[type]}" (chưa có ước lượng)`} × ${viNumber(c.automation_share)} (phần việc hub tự làm) × ${qualityText} = ${viNumber(hours)} giờ.`,
  ];

  const incident = isIncident(input.type, input.priority, input.severity);
  const weight = input.type === 'bug' ? (incident ? c.incident_weight : c.bug_weight) : 0;
  const incidents = round2(weight * quality);
  let revenue = 0;
  if (weight === 0) {
    lines.push(`Sự cố tránh được = 0 (loại "${TYPE_LABELS[type]}" không phải báo lỗi). Doanh thu bảo vệ = 0 ₫.`);
  } else {
    lines.push(`Sự cố tránh được = ${viNumber(weight)} (${incident ? 'lỗi mức sự cố: ưu tiên cao/khẩn cấp hoặc nghiêm trọng/chặn vận hành' : 'lỗi thường'}) × ${viNumber(quality)} = ${viNumber(incidents)}.`);
    const level = effectivePriority(input.priority, input.severity);
    const risk = c.revenue_at_risk_vnd[level];
    const doneAt = input.delivered_at ?? input.closed_at;
    const took = doneAt ? Math.max(0, (Date.parse(doneAt) - Date.parse(input.created_at)) / HOUR) : null;
    const speed = took === null
      ? c.floor_share
      : took <= c.fast_fix_hours ? 1 : 1 - (1 - c.floor_share) * Math.min(1, (took - c.fast_fix_hours) / c.decay_hours);
    const speedText = took === null
      ? `không rõ thời điểm bàn giao nên lấy mức sàn ${viNumber(c.floor_share)}`
      : took <= c.fast_fix_hours
      ? `bàn giao sau ${viNumber(took)} giờ, trong ${c.fast_fix_hours} giờ nên tính đủ 1`
      : `bàn giao sau ${viNumber(took)} giờ: 1 − ${viNumber(1 - c.floor_share)} × min(1, (${viNumber(took)} − ${c.fast_fix_hours}) / ${c.decay_hours}) = ${viNumber(speed)}`;
    revenue = roundVnd(weight * risk * speed * quality);
    lines.push(`Doanh thu bảo vệ = ${viNumber(weight)} × ${viVnd(risk)} (mức rủi ro ưu tiên "${PRIORITY_LABELS[level]}") × ${speedText} × ${viNumber(quality)} = ${viVnd(revenue)} (làm tròn nghìn đồng).`);
  }
  lines.push(`(${version}.)`);
  return { model_version: VALUE_MODEL_VERSION, hours_saved: hours, incidents_avoided: incidents, revenue_protected_vnd: revenue, method: lines.join(' ') };
}

// ---------- storage ----------

const TERMINAL_SQL = TERMINAL_STATUSES.map((s) => `'${s}'`).join(', ');

interface ValueRow {
  id: number; status: Status; type: string; priority: string; severity: string | null; estimate_hours: number | null;
  created_at: string; delivered_at: string | null; closed_at: string | null; reopens: number;
}

const SELECT_INPUT = `SELECT r.id, r.status, r.type, r.priority, r.severity, r.estimate_hours, r.created_at, r.delivered_at, r.closed_at,
  (SELECT COUNT(*) FROM events e WHERE e.request_id = r.id AND e.kind = 'action:reopen') AS reopens
  FROM requests r`;

async function store(env: Env, row: ValueRow, at: string): Promise<RequestValue> {
  const value = computeValue(row);
  const inputs = JSON.stringify({
    status: row.status, type: row.type, priority: row.priority, severity: row.severity, estimate_hours: row.estimate_hours,
    created_at: row.created_at, delivered_at: row.delivered_at, closed_at: row.closed_at, reopens: row.reopens,
  });
  await env.DB.prepare(
    `INSERT INTO request_value (request_id, model_version, hours_saved, incidents_avoided, revenue_protected_vnd, method, inputs, computed_at)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
     ON CONFLICT (request_id) DO UPDATE SET model_version = excluded.model_version, hours_saved = excluded.hours_saved,
       incidents_avoided = excluded.incidents_avoided, revenue_protected_vnd = excluded.revenue_protected_vnd,
       method = excluded.method, inputs = excluded.inputs, computed_at = excluded.computed_at`,
  ).bind(row.id, value.model_version, value.hours_saved, value.incidents_avoided, value.revenue_protected_vnd, value.method, inputs, at).run();
  return value;
}

/**
 * Computes and stores the value of one request that has reached a terminal status; null (nothing stored) otherwise.
 * Called right after an accept/close; the sweep below catches every other path.
 */
export async function recordRequestValue(env: Env, requestId: number, now = Date.now()): Promise<RequestValue | null> {
  const row = await env.DB.prepare(`${SELECT_INPUT} WHERE r.id = ? AND r.status IN (${TERMINAL_SQL})`).bind(requestId).first<ValueRow>();
  if (!row) return null;
  return store(env, row, new Date(now).toISOString());
}

/** A reopened request has no value until it closes again. */
export async function dropRequestValue(env: Env, requestId: number): Promise<void> {
  await env.DB.prepare('DELETE FROM request_value WHERE request_id = ?').bind(requestId).run();
}

/** Logs instead of failing the action that closed or reopened the request; the sweep repairs a miss. */
export async function syncRequestValue(env: Env, requestId: number, closed: boolean): Promise<void> {
  try {
    if (closed) await recordRequestValue(env, requestId); else await dropRequestValue(env, requestId);
  } catch (error) {
    console.error(JSON.stringify({ event: 'request_value_failed', requestId, closed, error: String(error) }));
  }
}

export const SWEEP_LIMIT = 200;

/**
 * Cron entry and backfill (idempotent): drops the value of every request that is no longer closed, then computes the
 * value of closed requests that have none, an older model version, or closed again after it was computed.
 */
export async function sweepRequestValues(env: Env, now: number, limit = SWEEP_LIMIT): Promise<{ computed: number; dropped: number }> {
  const dropped = await env.DB.prepare(
    `DELETE FROM request_value WHERE request_id IN (SELECT id FROM requests WHERE status NOT IN (${TERMINAL_SQL}))`,
  ).run();
  const { results } = await env.DB.prepare(
    `${SELECT_INPUT} LEFT JOIN request_value v ON v.request_id = r.id
      WHERE r.status IN (${TERMINAL_SQL})
        AND (v.request_id IS NULL OR v.model_version < ? OR v.computed_at < COALESCE(r.closed_at, ''))
      ORDER BY r.id LIMIT ?`,
  ).bind(VALUE_MODEL_VERSION, limit).all<ValueRow>();
  const at = new Date(now).toISOString();
  for (const row of results) await store(env, row, at);
  const out = { computed: results.length, dropped: dropped.meta.changes ?? 0 };
  if (out.computed || out.dropped) console.info(JSON.stringify({ event: 'request_value_sweep', ...out }));
  return out;
}

/** The full sweep reads every closed request, so the cron runs it at most hourly; a capped run (backlog left) goes on. */
export const SWEEP_GAP_MS = 60 * 60_000;
const SWEEP_KEY = 'request_value_sweep';

/** Cron entry (RT-0524 review): the closing action writes the value at once; this repair pass needs no 5-minute pace. */
export async function runValueSweep(env: Env, now: number): Promise<{ computed: number; dropped: number } | { skipped: true }> {
  const last = JSON.parse((await getSetting(env, SWEEP_KEY)) || '{}') as { at?: string; full?: boolean };
  if (last.at && !last.full && now - Date.parse(last.at) < SWEEP_GAP_MS) return { skipped: true };
  const out = await sweepRequestValues(env, now);
  await setSetting(env, SWEEP_KEY, JSON.stringify({ at: new Date(now).toISOString(), full: out.computed >= SWEEP_LIMIT }), new Date(now).toISOString());
  return out;
}
