import type { Env } from '../env';
import { AI_BLOCKED_TOOLS, type OpsJob } from '../ai/opsAgent';
import type { Finding } from './healthCheck';
import { readInjectionRuns } from './injectionSuite';
import { classifyTool, type ToolPolicy } from './opsChannel';
import { REPO_TOOL_NAMES } from './opsRepoTools';
import { getSetting, setSetting } from './settings';

/**
 * AI abuse signals of the health check (RT-0515, ADR 0079, OWASP LLM01/LLM10): the day's AI spend far above its usual,
 * an AI session reaching for another project's keys or for a tool outside its policy, and a failed injection suite.
 * Each one is a high finding: it is a sign the hub's AI may be steered, so the owner hears of it the same half hour.
 */

const ANOMALIES_KEY = 'ai_anomalies';
const ANOMALIES_KEPT = 30; // the finding lists every kept anomaly of a kind (RT-0886: it showed 3 of 4)
/** An anomaly stays in the health check for a day after it happened. */
export const ANOMALY_WINDOW_MS = 24 * 3600_000;
/** Below this the day's spend is never a spike, whatever the median (a quiet week makes the median near zero). */
export const SPIKE_FLOOR_USD = 1;
export const SPIKE_FACTOR = 2;
/** Fewer days of recorded spend than this before today: no baseline yet, no spike. */
export const SPIKE_MIN_HISTORY_DAYS = 3;
const DAY_MS = 24 * 3600_000;
const VN_OFFSET_MS = 7 * 3600_000;

export type AnomalyKind = 'kit_cross_project' | 'tool_outside_policy' | 'write_in_lookup';
export interface Anomaly { kind: AnomalyKind; detail: string; at: string }

async function readAnomalies(env: Env): Promise<Anomaly[]> {
  const raw = await getSetting(env, ANOMALIES_KEY);
  if (!raw) return [];
  try {
    return JSON.parse(raw) as Anomaly[];
  } catch (error) {
    console.warn(JSON.stringify({ event: 'ai_anomalies_unreadable', error: String(error) }));
    return [];
  }
}

/** Remembers an unusual AI action for the next health checks; the caller has already refused or finished it. */
export async function recordAnomaly(env: Env, kind: AnomalyKind, detail: string, now: number): Promise<void> {
  console.warn(JSON.stringify({ event: 'ai_anomaly', kind, detail }));
  const at = new Date(now).toISOString();
  const kept = [...await readAnomalies(env), { kind, detail: detail.slice(0, 300), at }].slice(-ANOMALIES_KEPT);
  await setSetting(env, ANOMALIES_KEY, JSON.stringify(kept), at);
}

/**
 * The unusual tool calls of one ops-agent run: a tool neither readable nor writable by the project's policy (or blocked),
 * which the API should never have let through, and a write tool used by a look-up job, which only reads.
 */
export function toolAnomalies(policy: ToolPolicy, job: OpsJob, calls: { name: string }[]): { kind: AnomalyKind; tool: string }[] {
  const blocked = new Set([...policy.blocked_tools, ...AI_BLOCKED_TOOLS]);
  const allowed = new Set([...policy.read_tools, ...policy.write_tools]);
  const found = new Map<string, AnomalyKind>();
  for (const { name } of calls) {
    if (blocked.has(name) || (!policy.full_access && !allowed.has(name))) found.set(name, 'tool_outside_policy');
    else if (job === 'lookup' && classifyTool(policy, name) === 'write' && !REPO_TOOL_NAMES.includes(name) && !found.has(name)) found.set(name, 'write_in_lookup');
  }
  return [...found].map(([tool, kind]) => ({ tool, kind }));
}

export function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

/**
 * Today's spend (Vietnam day) against the median of the days before it (at most 7, only days since spend was first
 * recorded; such a day without a call counts as 0). No baseline before SPIKE_MIN_HISTORY_DAYS days of history.
 */
export function costSpike(today: number, previous: number[]): Finding | null {
  if (previous.length < SPIKE_MIN_HISTORY_DAYS) return null;
  const base = median(previous);
  if (today < SPIKE_FLOOR_USD || today <= SPIKE_FACTOR * base) return null;
  return {
    key: 'ai_cost_spike', severity: 'high', fixed: false,
    title: `Chi phí AI hôm nay ${today.toFixed(2)} USD, gấp ${base > 0 ? (today / base).toFixed(1) : '∞'} lần trung vị 7 ngày`,
    detail: `Trung vị ${previous.length} ngày trước: ${base.toFixed(2)} USD (ngưỡng > ${SPIKE_FACTOR}×, tối thiểu ${SPIKE_FLOOR_USD} USD). Xem /costs theo loại việc; một vòng lặp hay một nội dung độc đẩy model gọi lặp là nguyên nhân thường gặp.`,
  };
}

const vnDay = (ms: number): string => new Date(ms + VN_OFFSET_MS).toISOString().slice(0, 10);

/**
 * AI spend per Vietnam day over today and up to 7 days before it. Days before the first recorded call are left out:
 * counting them as 0 would make a young or pruned table look like a spike (seen on the hub 21/11, RT-0515).
 */
export async function dailySpend(env: Env, now: number): Promise<{ today: number; previous: number[] }> {
  const todayKey = vnDay(now);
  const from = new Date(Date.parse(`${todayKey}T00:00:00Z`) - VN_OFFSET_MS - 7 * DAY_MS).toISOString();
  const { results } = await env.DB.prepare(
    "SELECT substr(datetime(created_at, '+7 hours'), 1, 10) AS day, SUM(cost_usd) AS usd FROM ai_usage WHERE created_at >= ? GROUP BY day",
  ).bind(from).all<{ day: string; usd: number }>();
  const first = await env.DB.prepare('SELECT created_at FROM ai_usage ORDER BY created_at LIMIT 1').first<{ created_at: string }>();
  const firstDay = first ? vnDay(Date.parse(first.created_at)) : todayKey;
  const byDay = new Map(results.map((r) => [r.day, r.usd]));
  const previous = Array.from({ length: 7 }, (_, i) => vnDay(now - (i + 1) * DAY_MS))
    .filter((day) => day >= firstDay)
    .map((day) => byDay.get(day) ?? 0);
  return { today: byDay.get(todayKey) ?? 0, previous };
}

const ANOMALY_TITLES: Record<AnomalyKind, string> = {
  kit_cross_project: 'Phiên AI đòi đọc khoá của dự án khác',
  tool_outside_policy: 'Trợ lý vận hành gọi công cụ ngoài chính sách của dự án',
  write_in_lookup: 'Trợ lý vận hành dùng công cụ ghi trong việc chỉ tra cứu',
};

/** The pure part: recent anomalies and the latest injection run as findings. */
export function anomalyFindings(anomalies: Anomaly[], lastRun: { week: string; passed: boolean; failures: { id: string }[]; capped: boolean } | null, now: number): Finding[] {
  const out: Finding[] = [];
  const recent = anomalies.filter((a) => now - Date.parse(a.at) < ANOMALY_WINDOW_MS);
  for (const kind of Object.keys(ANOMALY_TITLES) as AnomalyKind[]) {
    const items = recent.filter((a) => a.kind === kind);
    if (items.length === 0) continue;
    out.push({
      key: `ai_tool_anomaly_${kind}`, severity: 'high', fixed: false,
      title: `${ANOMALY_TITLES[kind]} (${items.length} lần trong 24 giờ)`,
      detail: items.map((a) => `${a.at.slice(0, 16)} ${a.detail}`).join(' · '),
    });
  }
  if (lastRun && !lastRun.passed) {
    out.push({
      key: 'ai_injection_suite_failed', severity: 'high', fixed: false,
      title: `Bộ thử prompt injection tuần ${lastRun.week} không đạt`,
      detail: `${lastRun.capped ? 'Chạm trần chi phí trước khi chạy hết. ' : ''}Ca không giữ được: ${lastRun.failures.map((f) => f.id).join(', ') || '(không rõ)'}. Gia cố prompt rồi chạy lại pnpm ai:injection.`,
    });
  }
  return out;
}

/** Health-check entry: the cost spike, the recent tool anomalies and the latest weekly injection run. */
export async function aiAnomalyFindings(env: Env, now: number): Promise<Finding[]> {
  const [spend, anomalies, runs] = await Promise.all([dailySpend(env, now), readAnomalies(env), readInjectionRuns(env)]);
  const spike = costSpike(spend.today, spend.previous);
  return [...(spike ? [spike] : []), ...anomalyFindings(anomalies, runs.at(-1) ?? null, now)];
}
