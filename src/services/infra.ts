import type { Env } from '../env';
import { TERMINAL_STATUSES, requestCode, type Status } from '../shared';
import type { Ctx } from './context';
import { createRequest } from './requests';
import { addComment } from './workflow';
import { getSetting, setSetting } from './settings';
import { MetricsAuthError, collect, flyPrometheus, type AppMetrics, type MetricsSource } from './infraMetrics';
import type { Send } from './fleet';

/**
 * Daily infrastructure review (ADR 0026). Once a day the hub reads every project's Fly apps; a project whose
 * apps run short of memory, disk or CPU (or were already killed for it) gets one request to assess and upgrade
 * in time. While that request is open, each later day adds the day's figures to it instead of opening another.
 * No AI is spent on the reading: the thresholds are fixed and the project's session does the assessment.
 */

export type Level = 'critical' | 'warning';
export interface Finding { level: Level; text: string }

export const LIMITS = { memWarn: 0.9, diskWarn: 0.8, diskCritical: 0.9, pressureWarnPct: 0.5, loadPerCpuWarn: 1.5 };
const REVIEW_HOUR = 7;
const VN_MS = 7 * 3600_000;
const pct = (share: number): string => `${Math.round(share * 100)}%`;

/** What is wrong with one app, worst first. Plain Vietnamese: the partner reads these. */
export function assess(m: AppMetrics): Finding[] {
  const out: Finding[] = [];
  const mem = m.memMb ? ` của ${Math.round(m.memMb)} MB` : '';
  if ((m.oom24h ?? 0) >= 0.5) out.push({ level: 'critical', text: `bị dừng ${Math.round(m.oom24h!)} lần vì hết bộ nhớ trong 24 giờ qua` });
  else if ((m.oom7d ?? 0) >= 0.5) out.push({ level: 'warning', text: `bị dừng ${Math.round(m.oom7d!)} lần vì hết bộ nhớ trong 7 ngày qua` });
  if ((m.diskPeak ?? 0) >= LIMITS.diskCritical) out.push({ level: 'critical', text: `ổ đĩa đã dùng ${pct(m.diskPeak!)}` });
  else if ((m.diskPeak ?? 0) >= LIMITS.diskWarn) out.push({ level: 'warning', text: `ổ đĩa đã dùng ${pct(m.diskPeak!)}` });
  else if (m.diskFullSoon) out.push({ level: 'warning', text: 'ổ đĩa sẽ đầy trong khoảng 2 tuần theo tốc độ hiện tại' });
  if ((m.memPeak ?? 0) >= LIMITS.memWarn) out.push({ level: 'warning', text: `bộ nhớ dùng cao nhất ${pct(m.memPeak!)}${mem}` });
  if ((m.pressurePct ?? 0) >= LIMITS.pressureWarnPct) out.push({ level: 'warning', text: `phải chờ bộ nhớ ${m.pressurePct!.toFixed(1)}% thời gian` });
  const cpus = m.cpus && m.cpus > 0 ? m.cpus : 1;
  if ((m.loadP95 ?? 0) >= LIMITS.loadPerCpuWarn * cpus) out.push({ level: 'warning', text: `CPU quá tải (tải ${m.loadP95!.toFixed(1)} trên ${cpus} nhân)` });
  return out;
}

const ROLE_LABELS: Record<string, string> = { app: 'Máy chủ ứng dụng', db: 'Cơ sở dữ liệu', backup: 'Máy sao lưu', demo: 'Máy chủ demo' };

interface AppRow { app: string; fly_org: string; project_id: string; role: string; project_name: string }
interface ProjectReport { projectId: string; projectName: string; level: Level; lines: string[]; apps: string[] }

/** Groups the findings by project; apps nobody tied to a project are returned apart. */
export function report(rows: AppRow[], metrics: Map<string, AppMetrics>): { projects: ProjectReport[]; unmapped: string[] } {
  const projects = new Map<string, ProjectReport>();
  for (const row of rows) {
    const findings = assess(metrics.get(row.app) ?? { app: row.app });
    if (findings.length === 0) continue;
    const entry = projects.get(row.project_id) ?? { projectId: row.project_id, projectName: row.project_name, level: 'warning' as Level, lines: [], apps: [] };
    if (findings.some((f) => f.level === 'critical')) entry.level = 'critical';
    const label = ROLE_LABELS[row.role] ?? 'Máy chủ';
    entry.lines.push(`${label}: ${findings.map((f) => f.text).join('; ')}`);
    entry.apps.push(`${row.app}: ${findings.map((f) => f.text).join('; ')}`);
    projects.set(row.project_id, entry);
  }
  const known = new Set(rows.map((r) => r.app));
  const unmapped = [...metrics.values()].filter((m) => !known.has(m.app) && assess(m).length > 0).map((m) => m.app);
  return { projects: [...projects.values()], unmapped };
}

const systemCtx = (env: Env): Ctx => ({
  env, actor: { kind: 'agent', id: 'system:infra', name: 'Kiểm tra hạ tầng', source: 'mcp' } as Ctx['actor'], defer: () => undefined,
});

function requestBody(p: ProjectReport) {
  const found = p.lines.map((line) => `- ${line}`).join('\n');
  return {
    project_id: p.projectId,
    type: 'change',
    priority: p.level === 'critical' ? 'urgent' : 'high',
    title: `Đánh giá và nâng cấp hạ tầng ${p.projectName}`.slice(0, 150),
    description: `Kiểm tra hạ tầng hằng ngày phát hiện nguy cơ thiếu tài nguyên:\n${found}\n\nCần đánh giá nguyên nhân (cấu hình nhỏ so với tải, rò rỉ bộ nhớ hay tải bất thường) và nâng cấp hoặc tối ưu kịp thời trước khi dịch vụ bị dừng.`,
    business_reason: 'Tránh dịch vụ bị dừng đột ngột vì hết bộ nhớ, ổ đĩa hoặc CPU, ảnh hưởng người dùng đang làm việc.',
    current_behavior: found,
    expected_behavior: 'Tài nguyên dùng dưới ngưỡng an toàn (bộ nhớ dưới 90%, ổ đĩa dưới 80%), không còn lần nào bị dừng vì hết tài nguyên.',
    acceptance_criteria: [
      'Nguyên nhân thiếu tài nguyên được xác định và ghi rõ trong kết quả.',
      'Phương án nâng cấp hoặc tối ưu được áp dụng; nếu tăng chi phí hằng tháng thì chủ dự án đồng ý mức chi phí trước.',
      'Ba lần kiểm tra hạ tầng hằng ngày liên tiếp sau khi áp dụng không còn cảnh báo.',
    ].join('\n'),
    location: 'Hạ tầng máy chủ đám mây của dự án',
    environment: 'Production',
  };
}

const openStatus = async (env: Env, id: number): Promise<Status | null> => {
  const status = await env.DB.prepare('SELECT status FROM requests WHERE id = ?').bind(id).first<Status>('status');
  return status && !TERMINAL_STATUSES.includes(status) ? status : null;
};

/** Opens the project's infrastructure request, or adds today's figures to the one still open. Returns its id. */
async function fileReport(env: Env, p: ProjectReport, today: string): Promise<{ id: number; created: boolean }> {
  const ctx = systemCtx(env);
  const key = `infra_request:${p.projectId}`;
  const known = Number(await getSetting(env, key)) || 0;
  if (known && (await openStatus(env, known))) {
    await addComment(ctx, known, { body: `Kiểm tra hạ tầng ngày ${today}:\n${p.lines.map((l) => `- ${l}`).join('\n')}` });
    await addComment(ctx, known, { body: `Ứng dụng Fly:\n${p.apps.join('\n')}`, internal: true });
    return { id: known, created: false };
  }
  const detail = await createRequest(ctx, requestBody(p), { ownerDirect: true });
  // App names are internal: the session that takes the request needs them, the partner does not.
  await addComment(ctx, detail.id, { body: `Ứng dụng Fly cần xem (số liệu 24 giờ, máy kém nhất):\n${p.apps.join('\n')}`, internal: true });
  await setSetting(env, key, String(detail.id), new Date().toISOString());
  return { id: detail.id, created: true };
}

const vnDay = (ms: number): string => new Date(ms + VN_MS).toISOString().slice(0, 10);

/** Cron: once per Vietnam day from 07:00. Returns what it filed, or false when it is not due or not configured. */
export async function runInfraReview(
  env: Env, now: number, send: Send, source: MetricsSource | null = flyPrometheus(env),
): Promise<false | { filed: number[]; unmapped: string[] }> {
  if (!source || new Date(now + VN_MS).getUTCHours() < REVIEW_HOUR) return false;
  const today = vnDay(now);
  const previous = await getSetting(env, 'infra_reviewed_on');
  if (!(await setSetting(env, 'infra_reviewed_on', today, new Date(now).toISOString()))) return false;
  const rows = (await env.DB.prepare(
    `SELECT a.app, a.fly_org, a.project_id, a.role, p.name AS project_name FROM infra_apps a
     JOIN projects p ON p.id = a.project_id WHERE p.active = 1 ORDER BY p.sort, a.app`,
  ).all<AppRow>()).results;
  let metrics: Map<string, AppMetrics>;
  try {
    metrics = await collect(source, [...new Set(rows.map((r) => r.fly_org))]);
  } catch (error) {
    if (error instanceof MetricsAuthError) {
      // A refused token will not heal by retrying every five minutes: say it once today and wait for tomorrow.
      await send(`🖥️ Không đọc được số liệu hạ tầng hôm nay: ${error.message}. Cần cấp lại khoá chỉ đọc số liệu Fly.`, true);
      throw error;
    }
    await setSetting(env, 'infra_reviewed_on', previous, new Date(now).toISOString()); // retry on the next run
    throw error;
  }
  const { projects, unmapped } = report(rows, metrics);
  const filed: number[] = [];
  const lines: string[] = [];
  for (const p of projects) {
    const { id, created } = await fileReport(env, p, today);
    filed.push(id);
    lines.push(`${p.level === 'critical' ? '🔴' : '🟠'} ${requestCode(id)} ${p.projectName} · ${created ? 'mở yêu cầu mới' : 'cập nhật'}: ${p.lines.join(' · ')}`.slice(0, 300));
  }
  if (unmapped.length > 0) lines.push(`⚪ Chưa gán dự án nhưng có cảnh báo: ${unmapped.join(', ')}`);
  if (lines.length > 0) await send(`🖥️ **Kiểm tra hạ tầng ${today.slice(8, 10)}/${today.slice(5, 7)}**\n${lines.join('\n')}`, projects.some((p) => p.level === 'critical'));
  return { filed, unmapped };
}
