import type { Env } from '../env';
import { TERMINAL_STATUSES, requestCode } from '../shared';
import { fileProposal, type Filed, type Proposal } from './aiLoop';
import { dailyCap, monthlyAiCap, weeklyCap } from './aiusage';
import { AVAILABILITY_OBJECTIVE, MIN_REQUESTS } from './slo';
import { getSetting, setSetting } from './settings';

/**
 * Trend scanner (RT-0522, ADR 0097). Once per Vietnam day the cron samples what the hub can measure into
 * `trend_samples` (migration 0092), fits a least-squares line through the last WINDOW_DAYS known samples of each metric
 * and looks HORIZON_DAYS ahead. A metric whose forecast reaches its threshold (a certificate: expiring within
 * CERT_WARN_DAYS) opens ONE preventive request in the hub's own project, through the same proposal service as the
 * hub's other self-filed work (origin ai_self: waits for the owner). While that request is open the metric files nothing.
 *
 * A metric the hub cannot read (no binding, no API token, a quiet day) is stored and reported as unknown, never as zero
 * and never as an error. Fewer than MIN_SAMPLES known samples: no forecast ("not enough data").
 */

export const TREND_PROJECT = 'request-tracking';
export const HORIZON_DAYS = 7;
export const WINDOW_DAYS = 14;
export const MIN_SAMPLES = 3;
export const CERT_WARN_DAYS = 14;
export const SAMPLE_RETENTION_DAYS = 90;
const GB = 1024 ** 3;
/** Workers Paid: 10 GB per D1 database. */
export const D1_LIMIT_BYTES = 10 * GB;
/** R2 storage included each month; above it the hub starts paying. */
export const R2_FREE_BYTES = 10 * GB;
/** Storage warns at this share of its limit, so there is time to act. */
export const STORAGE_SHARE = 0.8;
/** At most this many R2 list pages (1000 keys each) a day; a bigger bucket is unknown rather than a partial sum. */
export const R2_MAX_PAGES = 50;
/** Ops relay calls a day below which the error share says nothing. */
export const MIN_PROXY_CALLS = 20;
export const PROXY_ERROR_SHARE = 0.2;
export const INCIDENTS_PER_DAY = 10;
const DAY_KEY = 'trend_scan_day';
const DAY_MS = 86_400_000;
const VN_MS = 7 * 3600_000;

export const METRICS = [
  'd1_bytes', 'r2_bytes', 'tls_days_left', 'ai_daily_usd', 'cloud_month_usd', 'api_error_rate', 'ops_proxy_error_rate', 'incidents_per_day',
] as const;
export type Metric = (typeof METRICS)[number];

/** A reading: a number, or why there is none. */
export type Reading = { value: number } | { unknown: string };
export interface Sample { day: string; value: number }
export type Verdict = 'ok' | 'crosses' | 'not_enough_data' | 'unknown';
export interface MetricResult {
  metric: Metric; verdict: Verdict; samples: number; why?: string;
  value?: number; slope?: number; forecast?: number; threshold?: number;
}
export interface TrendResult {
  skipped?: 'not_due';
  day: string;
  metrics: MetricResult[];
  filed: Array<{ metric: Metric; request: string; duplicate: boolean }>;
  open: Metric[];
  errors: Array<{ metric: Metric; error: string }>;
}
export interface TrendDeps {
  d1Size?: (env: Env) => Promise<Reading>;
  r2Size?: (env: Env) => Promise<Reading>;
  /** Days left on the hub hostnames' TLS certificates (lowest). Default: unknown (see NO_TLS). */
  certDays?: (env: Env, hosts: string[]) => Promise<Reading>;
  file?: (env: Env, proposal: Proposal) => Promise<Filed>;
}

export const NO_TLS = 'Workers fetch exposes no peer certificate and the hub holds no Cloudflare SSL API token; Cloudflare renews its edge certificates itself.';
const NO_CLOUD_CAP = 'No cloud (Fly) cost cap is configured, so there is no threshold to forecast against.';

export const vnDay = (ms: number): string => new Date(ms + VN_MS).toISOString().slice(0, 10);
const dayStartMs = (day: string): number => Date.parse(`${day}T00:00:00+07:00`);
const shiftDay = (day: string, days: number): string => vnDay(dayStartMs(day) + days * DAY_MS);

/** Least-squares line through the samples (x in days from `day`); the value `horizon` days after `day`. */
export function linearForecast(samples: Sample[], day: string, horizon = HORIZON_DAYS): { slope: number; forecast: number } {
  const base = dayStartMs(day);
  const xs = samples.map((s) => (dayStartMs(s.day) - base) / DAY_MS);
  const n = samples.length;
  const meanX = xs.reduce((a, b) => a + b, 0) / n;
  const meanY = samples.reduce((a, s) => a + s.value, 0) / n;
  let num = 0;
  let den = 0;
  xs.forEach((x, i) => { num += (x - meanX) * (samples[i]!.value - meanY); den += (x - meanX) ** 2; });
  const slope = den === 0 ? 0 : num / den;
  return { slope, forecast: meanY + slope * (horizon - meanX) };
}

/** Verdict of a rising metric: crosses when the forecast reaches the threshold while it rises (or is already over). */
export function judge(metric: Metric, samples: Sample[], day: string, threshold: number): MetricResult {
  if (samples.length < MIN_SAMPLES) return { metric, verdict: 'not_enough_data', samples: samples.length, threshold, why: `${samples.length} of ${MIN_SAMPLES} samples` };
  const { slope, forecast } = linearForecast(samples, day);
  const value = samples[samples.length - 1]!.value;
  const crosses = forecast >= threshold && (slope > 0 || value >= threshold);
  return { metric, verdict: crosses ? 'crosses' : 'ok', samples: samples.length, value, slope, forecast, threshold };
}

// ---------- readings ----------

async function d1Bytes(env: Env): Promise<Reading> {
  const result = await env.DB.prepare('SELECT 1 AS one').run();
  const size = (result.meta as { size_after?: unknown }).size_after;
  return typeof size === 'number' && size > 0 ? { value: size } : { unknown: 'D1 returned no meta.size_after.' };
}

async function r2Bytes(env: Env): Promise<Reading> {
  if (!env.FILES || typeof env.FILES.list !== 'function') return { unknown: 'No R2 binding that can list.' };
  let cursor: string | undefined;
  let total = 0;
  for (let page = 0; page < R2_MAX_PAGES; page++) {
    const listed = await env.FILES.list({ cursor, limit: 1000 });
    for (const object of listed.objects) total += object.size;
    if (!listed.truncated) return { value: total };
    cursor = listed.cursor;
  }
  return { unknown: `R2 bucket larger than ${R2_MAX_PAGES} list pages.` };
}

const noCertReading = async (): Promise<Reading> => ({ unknown: NO_TLS });

/** UTC bounds of a Vietnam day. */
const bounds = (day: string): [string, string] => [new Date(dayStartMs(day)).toISOString(), new Date(dayStartMs(day) + DAY_MS).toISOString()];

async function aiSpent(env: Env, day: string): Promise<Reading> {
  const [from, to] = bounds(day);
  const total = await env.DB.prepare('SELECT COALESCE(SUM(cost_usd), 0) AS total FROM ai_usage WHERE created_at >= ? AND created_at < ?')
    .bind(from, to).first<number>('total');
  return { value: total ?? 0 };
}

async function cloudMonth(env: Env, day: string): Promise<Reading> {
  const total = await env.DB.prepare('SELECT total_usd FROM cloud_costs WHERE month = ?').bind(day.slice(0, 7)).first<number>('total_usd');
  return total === null ? { unknown: 'No cloud cost computed for this month yet.' } : { value: total };
}

async function apiErrorRate(env: Env, day: string): Promise<Reading> {
  const [from, to] = bounds(day);
  const row = await env.DB.prepare('SELECT COALESCE(SUM(total), 0) AS total, COALESCE(SUM(errors), 0) AS errors FROM slo_minutes WHERE minute >= ? AND minute < ?')
    .bind(from.slice(0, 16), to.slice(0, 16)).first<{ total: number; errors: number }>();
  const total = row?.total ?? 0;
  return total < MIN_REQUESTS ? { unknown: `Only ${total} API requests that day.` } : { value: (row?.errors ?? 0) / total };
}

async function proxyErrorRate(env: Env, day: string): Promise<Reading> {
  const [from, to] = bounds(day);
  const row = await env.DB.prepare(
    "SELECT COUNT(*) AS total, COALESCE(SUM(CASE WHEN outcome = 'upstream_error' THEN 1 ELSE 0 END), 0) AS errors FROM ops_proxy_calls WHERE created_at >= ? AND created_at < ?",
  ).bind(from, to).first<{ total: number; errors: number }>();
  const total = row?.total ?? 0;
  return total < MIN_PROXY_CALLS ? { unknown: `Only ${total} ops relay calls that day.` } : { value: (row?.errors ?? 0) / total };
}

async function incidents(env: Env, day: string): Promise<Reading> {
  const [from, to] = bounds(day);
  // New incidents of the day. A fingerprint folded onto the row of its cause is not a new incident (RT-0728); a row the
  // quiet window closed later still was one that day, so it keeps counting here (this is not an "active" reading).
  const n = await env.DB.prepare("SELECT COUNT(*) AS n FROM alert_incidents WHERE first_at >= ? AND first_at < ? AND closed_reason <> 'merged'")
    .bind(from, to).first<number>('n');
  return { value: n ?? 0 };
}

/** The tightest per-day share of the AI caps the hub knows (day, week / 7, month / 30). */
export const aiDailyThreshold = (env: Env): number => Math.min(dailyCap(env), weeklyCap(env) / 7, monthlyAiCap(env) / 30);

// ---------- samples ----------

async function store(env: Env, metric: Metric, day: string, reading: Reading, at: string): Promise<void> {
  const value = 'value' in reading ? reading.value : null;
  const note = 'unknown' in reading ? reading.unknown.slice(0, 300) : '';
  await env.DB.prepare(
    `INSERT INTO trend_samples (metric, day, value, note, taken_at) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(metric, day) DO UPDATE SET value = excluded.value, note = excluded.note, taken_at = excluded.taken_at`,
  ).bind(metric, day, value, note, at).run();
}

/** The newest known samples of the window up to `day`, oldest first; unknown days are not samples. */
async function known(env: Env, metric: Metric, day: string): Promise<Sample[]> {
  const { results } = await env.DB.prepare(
    'SELECT day, value FROM trend_samples WHERE metric = ? AND value IS NOT NULL AND day > ? AND day <= ? ORDER BY day DESC LIMIT ?',
  ).bind(metric, shiftDay(day, -WINDOW_DAYS), day, WINDOW_DAYS).all<Sample>();
  return results.reverse();
}

// ---------- the preventive request ----------

const TITLES: Record<Metric, string> = {
  d1_bytes: 'Dự báo: cơ sở dữ liệu D1 sắp đầy',
  r2_bytes: 'Dự báo: kho tệp R2 vượt hạn mức miễn phí',
  tls_days_left: 'Cảnh báo: chứng chỉ TLS của hub sắp hết hạn',
  ai_daily_usd: 'Dự báo: tiền AI mỗi ngày chạm trần ngân sách',
  cloud_month_usd: 'Dự báo: chi phí cloud vượt trần tháng',
  api_error_rate: 'Dự báo: tỉ lệ lỗi API vượt mục tiêu SLO',
  ops_proxy_error_rate: 'Dự báo: lỗi gọi bảng vận hành qua hub tăng cao',
  incidents_per_day: 'Dự báo: số sự cố mới mỗi ngày tăng vượt ngưỡng',
};

const WHAT: Record<Metric, string> = {
  d1_bytes: `Dung lượng D1 của hub; ngưỡng ${STORAGE_SHARE * 100}% giới hạn 10 GB của gói hiện tại`,
  r2_bytes: `Dung lượng kho tệp R2; ngưỡng ${STORAGE_SHARE * 100}% phần 10 GB đã gồm trong gói`,
  tls_days_left: `Số ngày còn lại của chứng chỉ TLS các tên miền của hub; ngưỡng ${CERT_WARN_DAYS} ngày`,
  ai_daily_usd: 'Tiền AI của hub mỗi ngày; ngưỡng là phần chia theo ngày chặt nhất của trần ngày/tuần/tháng',
  cloud_month_usd: 'Chi phí cloud (Fly) của tháng',
  api_error_rate: `Tỉ lệ lỗi API mỗi ngày; ngưỡng là ngân sách lỗi của mục tiêu khả dụng ${AVAILABILITY_OBJECTIVE * 100}%`,
  ops_proxy_error_rate: `Tỉ lệ lỗi upstream của các lần gọi bảng vận hành qua hub (ops_proxy_calls); ngưỡng ${PROXY_ERROR_SHARE * 100}%`,
  incidents_per_day: `Số sự cố mới mỗi ngày (alert_incidents); ngưỡng ${INCIDENTS_PER_DAY} sự cố/ngày`,
};

const fmt = (metric: Metric, value: number): string => {
  if (metric === 'd1_bytes' || metric === 'r2_bytes') return `${(value / GB).toFixed(3)} GB`;
  if (metric === 'ai_daily_usd' || metric === 'cloud_month_usd') return `${value.toFixed(2)} USD`;
  if (metric === 'tls_days_left') return `${Math.floor(value)} ngày`;
  if (metric === 'incidents_per_day') return value.toFixed(1);
  return `${(value * 100).toFixed(3)}%`;
};

export function proposalOf(r: MetricResult, samples: Sample[]): Proposal {
  const rows = samples.map((s) => `| ${s.day} | ${fmt(r.metric, s.value)} |`).join('\n');
  const facts = r.metric === 'tls_days_left'
    ? `- Còn lại: **${fmt(r.metric, r.value ?? 0)}**\n- Ngưỡng: **${CERT_WARN_DAYS} ngày**`
    : `- Dự báo sau ${HORIZON_DAYS} ngày: **${fmt(r.metric, r.forecast ?? 0)}**\n- Ngưỡng: **${fmt(r.metric, r.threshold ?? 0)}**\n- Mẫu: ${r.samples}`;
  return {
    project_id: TREND_PROJECT,
    title: TITLES[r.metric],
    priority: 'normal',
    owner_provides: '',
    description: [
      `${WHAT[r.metric]}. Bộ quét xu hướng hằng ngày dự báo chỉ số này vượt ngưỡng trong ${HORIZON_DAYS} ngày tới.`,
      facts,
      rows ? `| Ngày (giờ VN) | Giá trị |\n|---|---|\n${rows}` : '',
      '_Do bộ quét xu hướng hằng ngày của hub lập (RT-0522, ADR 0097)._',
    ].filter(Boolean).join('\n\n'),
    business_reason: `Xử lý trước khi chạm ngưỡng để tránh sự cố hoặc chi phí ngoài gói hiện tại (${r.metric}).`,
    acceptance_criteria: `Tìm nguyên nhân của ${r.metric} và xử lý (dọn, giới hạn, gia hạn hoặc nâng ngưỡng có duyệt).\nDự báo ${HORIZON_DAYS} ngày của bộ quét xu hướng về dưới ngưỡng.`,
  };
}

/** True while the request this metric filed (or was folded into) is still open. */
async function hasOpenRequest(env: Env, metric: Metric): Promise<boolean> {
  const id = Number(await getSetting(env, `trend_request:${metric}`));
  if (!id) return false;
  const status = await env.DB.prepare('SELECT status FROM requests WHERE id = ?').bind(id).first<string>('status');
  return status !== null && !TERMINAL_STATUSES.includes(status as (typeof TERMINAL_STATUSES)[number]);
}

// ---------- the scan ----------

interface Probe { metric: Metric; day: string; read: () => Promise<Reading>; threshold: number | null; noThreshold?: string }

function probes(env: Env, today: string, deps: TrendDeps): Probe[] {
  const yesterday = shiftDay(today, -1); // per-day rates are read for the last full Vietnam day
  const hosts = [new URL(env.PUBLIC_URL).host];
  return [
    { metric: 'd1_bytes', day: today, read: () => (deps.d1Size ?? d1Bytes)(env), threshold: D1_LIMIT_BYTES * STORAGE_SHARE },
    { metric: 'r2_bytes', day: today, read: () => (deps.r2Size ?? r2Bytes)(env), threshold: R2_FREE_BYTES * STORAGE_SHARE },
    { metric: 'tls_days_left', day: today, read: () => (deps.certDays ?? noCertReading)(env, hosts), threshold: CERT_WARN_DAYS },
    { metric: 'ai_daily_usd', day: yesterday, read: () => aiSpent(env, yesterday), threshold: aiDailyThreshold(env) },
    { metric: 'cloud_month_usd', day: today, read: () => cloudMonth(env, today), threshold: null, noThreshold: NO_CLOUD_CAP },
    { metric: 'api_error_rate', day: yesterday, read: () => apiErrorRate(env, yesterday), threshold: 1 - AVAILABILITY_OBJECTIVE },
    { metric: 'ops_proxy_error_rate', day: yesterday, read: () => proxyErrorRate(env, yesterday), threshold: PROXY_ERROR_SHARE },
    { metric: 'incidents_per_day', day: yesterday, read: () => incidents(env, yesterday), threshold: INCIDENTS_PER_DAY },
  ];
}

async function evaluate(env: Env, probe: Probe, at: string): Promise<{ result: MetricResult; samples: Sample[] }> {
  const reading = await probe.read();
  await store(env, probe.metric, probe.day, reading, at);
  if ('unknown' in reading) return { result: { metric: probe.metric, verdict: 'unknown', samples: 0, why: reading.unknown }, samples: [] };
  if (probe.threshold === null) return { result: { metric: probe.metric, verdict: 'unknown', samples: 0, value: reading.value, why: probe.noThreshold }, samples: [] };
  if (probe.metric === 'tls_days_left') {
    // A certificate does not trend: it expires on a date. One reading is enough.
    const crosses = reading.value <= probe.threshold;
    return { result: { metric: probe.metric, verdict: crosses ? 'crosses' : 'ok', samples: 1, value: reading.value, threshold: probe.threshold }, samples: [] };
  }
  const samples = await known(env, probe.metric, probe.day);
  return { result: judge(probe.metric, samples, probe.day, probe.threshold), samples };
}

export async function runTrendScan(env: Env, now = Date.now(), deps: TrendDeps = {}): Promise<TrendResult> {
  const day = vnDay(now);
  const at = new Date(now).toISOString();
  const result: TrendResult = { day, metrics: [], filed: [], open: [], errors: [] };
  // Claimed atomically first: one scan per Vietnam day, whatever runs in parallel.
  const previous = await getSetting(env, DAY_KEY);
  if (!(await setSetting(env, DAY_KEY, day, at))) return { ...result, skipped: 'not_due' };
  try {
    await env.DB.prepare('DELETE FROM trend_samples WHERE day < ?').bind(shiftDay(day, -SAMPLE_RETENTION_DAYS)).run();
  } catch (error) {
    // The table itself is unusable: give the day back so the next round retries, and fail the job.
    await setSetting(env, DAY_KEY, previous, at);
    throw error;
  }
  for (const probe of probes(env, day, deps)) {
    try {
      const { result: judged, samples } = await evaluate(env, probe, at);
      result.metrics.push(judged);
      if (judged.verdict === 'crosses') await fileFor(env, judged, samples, at, deps, result);
    } catch (error) {
      console.error(JSON.stringify({ event: 'trend_scan_failed', metric: probe.metric, error: String(error) }));
      result.errors.push({ metric: probe.metric, error: String(error).slice(0, 300) });
    }
  }
  console.info(JSON.stringify({
    event: 'trend_scan', day, filed: result.filed, open: result.open, errors: result.errors.length,
    metrics: result.metrics.map((m) => ({ metric: m.metric, verdict: m.verdict, samples: m.samples, forecast: m.forecast, threshold: m.threshold, why: m.why })),
  }));
  return result;
}

async function fileFor(env: Env, judged: MetricResult, samples: Sample[], at: string, deps: TrendDeps, result: TrendResult): Promise<void> {
  if (await hasOpenRequest(env, judged.metric)) {
    result.open.push(judged.metric);
    return;
  }
  const filed = await (deps.file ?? fileProposal)(env, proposalOf(judged, samples));
  const id = filed.id ?? filed.duplicateOf;
  if (id === null) throw new Error(`preventive request not filed: ${filed.reason}`);
  await setSetting(env, `trend_request:${judged.metric}`, String(id), at);
  result.filed.push({ metric: judged.metric, request: requestCode(id), duplicate: filed.id === null });
}
