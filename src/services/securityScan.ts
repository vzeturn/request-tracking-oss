import type { Env } from '../env';
import { fileProposal } from './aiLoop';
import { autonomyPause } from './autonomyPause';
import { KEYRING_PROJECT } from './capabilityAutoSupply';
import { effectiveKit } from './cloudPass';
import type { Fetcher } from './githubKnowledge';
import { getSetting, setSetting } from './settings';
import { vietnamWeek } from './uiReview';

/**
 * Weekly dependency and secret scan of every repository the hub knows (RT-1177). It runs inside the hub cron, no GitHub
 * Actions: once per ISO week (Vietnam time, from Monday) it reads each project repository's open Dependabot alerts
 * (vulnerable dependencies) and secret-scanning alerts through the keyring kit's GH_TOKEN, stores one report row per
 * repository (setting `security_scan_report`) and files one request per repository by severity: critical (or any leaked
 * secret) = urgent, high = high. Medium and low stay in the report. Read-only on GitHub; a leaked secret's value is never
 * read or stored (only its type and the alert link). A repository whose alerts cannot be read (feature off, no access) is
 * reported as `unavailable` with the reason, never as clean.
 */

export const WEEK_KEY = 'security_scan_week';
export const REPORT_KEY = 'security_scan_report';
export const PAUSED_KEY = 'security_scan_paused';
export const TITLE_PREFIX = 'Lỗ hổng bảo mật cần xử lý';
const API = 'https://api.github.com';
const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const PAGE = 100;
const MAX_PAGES = 5;

export type Severity = 'critical' | 'high' | 'medium' | 'low';
export interface Finding { kind: 'dependency' | 'secret'; severity: Severity; label: string; where: string; url: string }
export interface RepoReport {
  project: string; repo: string; status: 'ok' | 'unavailable'; reason: string;
  counts: Record<Severity, number>; secrets: number; findings: Finding[];
}
export type SecurityScanRun = { skipped: 'paused' | 'done' | 'no_token' } | { week: string; repos: number; filed: Array<{ project: string; id: number }>; existing: string[]; unavailable: string[]; failed: string[] };

const emptyCounts = (): Record<Severity, number> => ({ critical: 0, high: 0, medium: 0, low: 0 });
const SEVERITIES: readonly Severity[] = ['critical', 'high', 'medium', 'low'];
const clip = (text: string, max: number): string => (text.length <= max ? text : `${text.slice(0, max - 1)}…`);
const str = (value: unknown, max: number): string => (typeof value === 'string' ? clip(value.trim(), max) : '');

interface Read { ok: true; items: Array<Record<string, unknown>> }
interface Unread { ok: false; reason: string }

async function readAlerts(path: string, token: string, fetcher: Fetcher): Promise<Read | Unread> {
  const items: Array<Record<string, unknown>> = [];
  for (let page = 1; page <= MAX_PAGES; page += 1) {
    const response = await fetcher(`${API}${path}${path.includes('?') ? '&' : '?'}per_page=${PAGE}&page=${page}`, {
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'User-Agent': 'request-tracking-hub', 'X-GitHub-Api-Version': '2022-11-28' },
    });
    if (!response.ok) return { ok: false, reason: `GitHub ${response.status} on ${path.split('?')[0]}` };
    const body = (await response.json()) as unknown;
    if (!Array.isArray(body)) return { ok: false, reason: `GitHub answered a non-list on ${path.split('?')[0]}` };
    items.push(...(body as Array<Record<string, unknown>>));
    if (body.length < PAGE) break;
    if (page === MAX_PAGES) return { ok: false, reason: `more than ${PAGE * MAX_PAGES} alerts on ${path.split('?')[0]}: list truncated` };
  }
  return { ok: true, items };
}

/** Dependabot severity names map 1:1; anything else (null, "moderate") is read conservatively as medium. */
export function severityOf(raw: unknown): Severity {
  const text = typeof raw === 'string' ? raw.toLowerCase() : '';
  return (SEVERITIES as readonly string[]).includes(text) ? (text as Severity) : 'medium';
}

export function dependencyFinding(alert: Record<string, unknown>): Finding {
  const advisory = (alert.security_advisory ?? {}) as Record<string, unknown>;
  const dependency = (alert.dependency ?? {}) as Record<string, unknown>;
  const pkg = (dependency.package ?? {}) as Record<string, unknown>;
  return {
    kind: 'dependency', severity: severityOf(advisory.severity),
    label: `${str(pkg.name, 80) || 'package'}: ${str(advisory.summary, 140) || str(advisory.ghsa_id, 40)}`,
    where: str(dependency.manifest_path, 120), url: str(alert.html_url, 200),
  };
}

/** A secret alert is always critical; only its type and link are kept, never the secret itself. */
export function secretFinding(alert: Record<string, unknown>): Finding {
  return {
    kind: 'secret', severity: 'critical',
    label: str(alert.secret_type_display_name, 120) || str(alert.secret_type, 80) || 'secret',
    where: '', url: str(alert.html_url, 200),
  };
}

export async function scanRepo(project: string, repo: string, token: string, fetcher: Fetcher): Promise<RepoReport> {
  const report: RepoReport = { project, repo, status: 'ok', reason: '', counts: emptyCounts(), secrets: 0, findings: [] };
  if (!REPO_RE.test(repo)) return { ...report, status: 'unavailable', reason: 'no valid owner/name repository set' };
  const [deps, secrets] = await Promise.all([
    readAlerts(`/repos/${repo}/dependabot/alerts?state=open`, token, fetcher),
    readAlerts(`/repos/${repo}/secret-scanning/alerts?state=open`, token, fetcher),
  ]);
  const reasons: string[] = [];
  if (deps.ok) for (const alert of deps.items) { const f = dependencyFinding(alert); report.counts[f.severity] += 1; report.findings.push(f); } else reasons.push(deps.reason);
  if (secrets.ok) for (const alert of secrets.items) { const f = secretFinding(alert); report.counts.critical += 1; report.secrets += 1; report.findings.push(f); } else reasons.push(secrets.reason);
  // One half readable still reports what it saw; a half that could not be read is named, so "0" is never read as "clean".
  if (reasons.length > 0) { report.status = 'unavailable'; report.reason = reasons.join('; '); }
  report.findings.sort((a, b) => SEVERITIES.indexOf(a.severity) - SEVERITIES.indexOf(b.severity));
  report.findings = report.findings.slice(0, 40);
  return report;
}

const priorityOf = (r: RepoReport): 'urgent' | 'high' | 'normal' | null => (r.counts.critical > 0 ? 'urgent' : r.counts.high > 0 ? 'high' : r.counts.medium > 0 ? 'normal' : null);

export function proposalOf(r: RepoReport, week: string) {
  const urgent = priorityOf(r) === 'urgent';
  const lines = r.findings.filter((f) => f.severity === 'critical' || f.severity === 'high' || (priorityOf(r) === 'normal' && f.severity === 'medium')).slice(0, 20)
    .map((f) => `- [${f.severity}] ${f.kind === 'secret' ? 'Bí mật lộ' : 'Phụ thuộc'}: ${f.label}${f.where ? ` (${f.where})` : ''}${f.url ? ` ${f.url}` : ''}`);
  return {
    project_id: r.project,
    // The two levels read differently on purpose: the duplicate check (title similarity) must not fold a new critical onto an open high request.
    title: urgent ? `Khẩn cấp: bí mật bị lộ hoặc lỗ hổng nghiêm trọng của kho ${r.project} ${week}` : priorityOf(r) === 'normal' ? `${TITLE_PREFIX} mức trung bình ở ${r.project} ${week}` : `${TITLE_PREFIX} mức cao ở ${r.project} ${week}`,
    description: [
      `Quét hằng tuần (${week}) kho ${r.repo}: ${r.counts.critical} nghiêm trọng (${r.secrets} bí mật lộ), ${r.counts.high} cao, ${r.counts.medium} trung bình, ${r.counts.low} thấp.`,
      '**Mục cần xử lý:**', ...lines, '',
      'Bí mật lộ: thu hồi và cấp lại khoá trước, rồi gỡ khỏi mã và lịch sử; không dán giá trị khoá vào PR hay bình luận. Phụ thuộc: nâng lên bản đã vá, chạy kiểm thử.',
    ].join('\n'),
    business_reason: 'Lỗ hổng phụ thuộc và bí mật lộ là đường vào trực tiếp cho kẻ tấn công; phát hiện hằng tuần giúp xử lý trước khi bị khai thác.',
    acceptance_criteria: [
      `1. Cảnh báo ${urgent ? 'nghiêm trọng' : priorityOf(r) === 'normal' ? 'mức trung bình' : 'mức cao'} của ${r.repo} đã đóng (bản vá, hoặc bác bỏ có lý do ghi trên cảnh báo).`,
      '2. Khoá bị lộ (nếu có) đã được thu hồi và cấp lại; kiểm thử của dự án xanh.',
      '3. PR và commit nêu trong phần bàn giao.',
    ].join('\n'),
    owner_provides: '',
    priority: priorityOf(r) ?? 'normal',
    approveNow: true,
    roadmap: true,
    footer: '_Quét bảo mật hằng tuần của hub (RT-1177): không dùng GitHub Actions; tạm dừng bằng setting security_scan_paused = 1._',
  } as const;
}

export function reportText(week: string, reports: RepoReport[]): string {
  const rows = reports.map((r) => `${r.repo || r.project}: ${r.status === 'ok' ? 'ok' : `unavailable (${r.reason})`}; critical ${r.counts.critical} (secrets ${r.secrets}), high ${r.counts.high}, medium ${r.counts.medium}, low ${r.counts.low}`);
  return [`Security scan ${week}: ${reports.length} repositories`, ...rows].join('\n');
}

/** Cron entry. Idempotent per week: the week mark moves only when nothing failed, and a repeat files nothing twice. */
export async function runSecurityScan(env: Env, now: number, fetcher: Fetcher = fetch): Promise<SecurityScanRun> {
  if ((await getSetting(env, PAUSED_KEY)) === '1' || (await autonomyPause(env)).paused) return { skipped: 'paused' };
  // Daily (RT-1543): a critical alert must not wait up to a week. The mark is the Vietnam calendar day; titles keep the ISO week so an unresolved alert folds onto its open request.
  const { week } = vietnamWeek(now);
  const day = new Date(now + 7 * 3_600_000).toISOString().slice(0, 10);
  if ((await getSetting(env, WEEK_KEY)) === day) return { skipped: 'done' };
  let token = '';
  try {
    token = (await effectiveKit(env, KEYRING_PROJECT)).GH_TOKEN ?? ''; // shared layers too (RT-1304)
  } catch (error) {
    console.error(JSON.stringify({ event: 'security_scan_kit_failed', error: String(error) }));
  }
  if (!token) throw new Error('security scan: GH_TOKEN missing from the keyring kit');
  const { results: projects } = await env.DB.prepare(`SELECT id, github FROM projects WHERE active = 1 AND TRIM(github) <> '' ORDER BY id`).all<{ id: string; github: string }>();
  const reports: RepoReport[] = [];
  const filed: Array<{ project: string; id: number }> = [];
  const existing: string[] = [];
  const failed: string[] = [];
  for (const p of projects) {
    let report: RepoReport;
    try {
      report = await scanRepo(p.id, p.github.trim(), token, fetcher);
    } catch (error) {
      failed.push(`${p.id}: ${error instanceof Error ? error.message : String(error)}`);
      continue;
    }
    reports.push(report);
    if (priorityOf(report) === null) continue;
    const result = await fileProposal(env, proposalOf(report, week));
    if (result.id !== null) filed.push({ project: p.id, id: result.id });
    else if (result.reason === 'duplicate' || result.reason === 'unknown_project') existing.push(p.id);
    else failed.push(`${p.id}: ${result.reason}`);
  }
  const at = new Date(now).toISOString();
  await setSetting(env, REPORT_KEY, JSON.stringify({ week, day, at, repos: reports }), at);
  const unavailable = reports.filter((r) => r.status === 'unavailable').map((r) => r.project);
  if (failed.length === 0) await setSetting(env, WEEK_KEY, day, at);
  console.info(JSON.stringify({ event: 'security_scan_run', week, repos: reports.length, filed, existing, unavailable, failed, summary: reportText(week, reports) }));
  if (failed.length > 0) throw new Error(`security scan incomplete: ${failed.join('; ')}`);
  return { week, repos: reports.length, filed, existing, unavailable, failed };
}
