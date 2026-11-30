import type { Env } from '../env';
import { DAY_MS, DAY_OFFSET_MS } from '../ai/keyCycle';
import { getSetting, setSetting } from './settings';

/**
 * RT-1626: once a Vietnam day (after REPORT_HOUR) the outcome of the previous day's hub code jobs (hub_code_jobs, by
 * finished_at): done split by PR merged, PR left open (one repo or several) and slice plans; handed_off and failed
 * grouped by reason, numbers folded so "PR 12" and "PR 13" count together. Kept in setting hub_code_report and, when
 * the hub's Discord channel is set up, posted there. Reads only; no model call.
 */
export const HUB_CODE_REPORT_KEY = 'hub_code_report';
const REPORT_DAY_KEY = 'hub_code_report_day';
export const REPORT_HOUR = 8;
const TOP_REASONS = 8;

export interface ReasonCount { reason: string; count: number }
export interface HubCodeReport {
  day: string; total: number;
  done: { total: number; merged: number; open_pr: number; multi_repo: number; plans: number };
  handed_off: { total: number; reasons: ReasonCount[] };
  failed: { total: number; reasons: ReasonCount[] };
  skipped: number; running: number;
}

const localDay = (now: number): string => new Date(now + DAY_OFFSET_MS).toISOString().slice(0, 10);

/** A reason as the report groups it: numbers and hashes folded, whitespace squeezed, cut to 80 characters. */
export const reasonKey = (reason: string): string =>
  reason.replace(/\b[0-9a-f]{7,40}\b/g, '<sha>').replace(/\d+/g, '#').replace(/\s+/g, ' ').trim().slice(0, 80) || '(không ghi lý do)';

function group(rows: ReadonlyArray<{ reason: string }>): ReasonCount[] {
  const counts = new Map<string, number>();
  for (const r of rows) counts.set(reasonKey(r.reason), (counts.get(reasonKey(r.reason)) ?? 0) + 1);
  return [...counts].map(([reason, count]) => ({ reason, count })).sort((a, b) => b.count - a.count || a.reason.localeCompare(b.reason));
}

/** The report of Vietnam day `day` (YYYY-MM-DD). */
export async function hubCodeReport(env: Env, day: string): Promise<HubCodeReport> {
  const from = new Date(Date.parse(`${day}T00:00:00Z`) - DAY_OFFSET_MS).toISOString();
  const to = new Date(Date.parse(from) + DAY_MS).toISOString();
  const rows = (await env.DB.prepare(
    "SELECT state, COALESCE(reason, '') AS reason FROM hub_code_jobs WHERE finished_at >= ? AND finished_at < ?",
  ).bind(from, to).all<{ state: string; reason: string }>()).results;
  const running = await env.DB.prepare("SELECT COUNT(*) AS n FROM hub_code_jobs WHERE state = 'running'").first<{ n: number }>();
  const of = (state: string) => rows.filter((r) => r.state === state);
  const done = of('done');
  const merged = done.filter((r) => /^PR \d+ merged/.test(r.reason)).length;
  const multi = done.filter((r) => /multi-repo/.test(r.reason)).length;
  const plans = done.filter((r) => /^plan /.test(r.reason)).length;
  return {
    day, total: rows.length,
    done: { total: done.length, merged, open_pr: done.length - merged - multi - plans, multi_repo: multi, plans },
    handed_off: { total: of('handed_off').length, reasons: group(of('handed_off')) },
    failed: { total: of('failed').length, reasons: group(of('failed')) },
    skipped: of('skipped').length, running: Number(running?.n ?? 0),
  };
}

const lines = (reasons: readonly ReasonCount[]): string[] => [
  ...reasons.slice(0, TOP_REASONS).map((r) => `  - ${r.count} × ${r.reason}`),
  ...(reasons.length > TOP_REASONS ? [`  - … ${reasons.length - TOP_REASONS} lý do khác`] : []),
];

export function reportText(r: HubCodeReport): string {
  return [
    `Job mã của hub ngày ${r.day} (RT-1626): ${r.total} job kết thúc${r.running ? `, ${r.running} đang chạy` : ''}.`,
    `- Xong: ${r.done.total} (PR đã merge ${r.done.merged}, PR chờ phiên merge ${r.done.open_pr}, nhiều repo chờ merge ${r.done.multi_repo}, kế hoạch ${r.done.plans})`,
    `- Trả cho phiên: ${r.handed_off.total}`, ...lines(r.handed_off.reasons),
    `- Lỗi: ${r.failed.total}`, ...lines(r.failed.reasons),
    ...(r.skipped ? [`- Bỏ qua: ${r.skipped}`] : []),
  ].join('\n');
}

export type ReportTick = 'not_due' | 'empty' | 'sent';

/**
 * Cron job: the previous Vietnam day's report once a day after REPORT_HOUR. A day without finished jobs is marked done
 * and not posted. `send` posts the text (ops.ts: the hub channel); its failure is thrown after the report is stored, so
 * the day is retried on the next tick.
 */
export async function runHubCodeReport(env: Env, now: number, send: ((text: string) => Promise<void>) | null): Promise<ReportTick> {
  const today = localDay(now);
  if (new Date(now + DAY_OFFSET_MS).getUTCHours() < REPORT_HOUR || (await getSetting(env, REPORT_DAY_KEY)) === today) return 'not_due';
  const report = await hubCodeReport(env, localDay(now - DAY_MS));
  const at = new Date(now).toISOString();
  await setSetting(env, HUB_CODE_REPORT_KEY, JSON.stringify(report), at);
  if (report.total > 0 && send) await send(reportText(report));
  await setSetting(env, REPORT_DAY_KEY, today, at);
  console.info(JSON.stringify({ event: 'hub_code_report', day: report.day, total: report.total, done: report.done.total, handed_off: report.handed_off.total, failed: report.failed.total }));
  return report.total > 0 ? 'sent' : 'empty';
}
