import { invalid } from '../env';
import { requestCode, TERMINAL_STATUSES } from '../shared';
import type { Ctx } from './context';
import { POST_RELEASE_ACTOR } from './postReleaseIncident';
import { createRequest } from './requests';
import type { Env } from '../env';

/** Report of scripts/perf-gate.mjs (RT-1172): a push/release went over the project's performance budget and was blocked. */
export interface PerfBreachReport { project_id: string; version: string; breaches: string[] }

const text = (value: unknown, max: number): string => (typeof value === 'string' ? value.trim().slice(0, max) : '');

export function parsePerfBreach(body: unknown): PerfBreachReport {
  const b = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
  const project_id = text(b.project_id, 80);
  const breaches = Array.isArray(b.breaches) ? b.breaches.map((r) => text(r, 300)).filter((r) => r !== '').slice(0, 10) : [];
  if (project_id === '' || breaches.length === 0) throw invalid('project_id and at least one breach are required.');
  return { project_id, version: text(b.version, 80) || 'unversioned', breaches };
}

export const perfBreachDescription = (r: PerfBreachReport): string => [
  `Cổng hiệu năng trước phát hành đã chặn bản \`${r.version}\` của dự án ${r.project_id}: vượt ngân sách trong perf/budgets.json.`, '',
  '**Vượt ngưỡng:**', ...r.breaches.map((x) => `- ${x}`), '',
  'Cần tối ưu về dưới ngưỡng (hoặc nêu lý do nâng ngưỡng trong commit) rồi chạy lại cổng trước khi phát hành.',
].join('\n');

/** Files (or finds) the RT of a blocked version; the same (project, version) reuses the open one. */
export async function filePerfBreach(env: Env, body: unknown): Promise<{ request: string; reused: boolean }> {
  const report = parsePerfBreach(body);
  const key = `perf:${report.project_id}:${report.version}`;
  const marks = TERMINAL_STATUSES.map(() => '?').join(', ');
  const open = await env.DB.prepare(`SELECT id FROM requests WHERE origin_key = ? AND origin = 'ai_upgrade' AND status NOT IN (${marks}) ORDER BY id LIMIT 1`)
    .bind(key, ...TERMINAL_STATUSES).first<{ id: number }>();
  if (open) return { request: requestCode(open.id), reused: true };
  const pending: Promise<unknown>[] = [];
  const ctx: Ctx = { env, actor: POST_RELEASE_ACTOR, defer: (work) => { pending.push(work); } };
  const created = await createRequest(ctx, {
    project_id: report.project_id, type: 'bug', severity: 'major', priority: 'high',
    title: `Hiệu năng: bản ${report.version} của ${report.project_id} vượt ngân sách`.slice(0, 150),
    description: perfBreachDescription(report),
  }, { origin: 'ai_upgrade', originKey: key, approveNow: true });
  for (const outcome of await Promise.allSettled(pending)) {
    if (outcome.status === 'rejected') console.error(JSON.stringify({ event: 'perf_breach_side_effect_failed', request: requestCode(created.id), error: outcome.reason instanceof Error ? outcome.reason.message : String(outcome.reason) }));
  }
  return { request: requestCode(created.id), reused: false };
}
