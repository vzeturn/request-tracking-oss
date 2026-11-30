import { invalid } from '../env';
import { requestCode, TERMINAL_STATUSES } from '../shared';
import type { Ctx } from './context';
import { POST_RELEASE_ACTOR } from './postReleaseIncident';
import { createRequest } from './requests';
import type { Env } from '../env';

/**
 * Report of scripts/canary.mjs (RT-1175, ADR 0142): a production deploy breached its SLO inside the canary window and the
 * script already rolled it back (or failed to). The hub files ONE urgent incident per (project, bad version).
 */

export interface CanaryReport {
  project_id: string; target: 'worker' | 'fly'; app: string; url: string; from: string; to: string;
  rolled_back: boolean; rolled_back_to?: string; reasons: string[]; samples: number;
}

const clip = (text: string, max: number): string => (text.length <= max ? text : `${text.slice(0, max - 1)}…`);
const text = (value: unknown, max: number): string => (typeof value === 'string' ? value.trim().slice(0, max) : '');

export function parseCanaryReport(body: unknown): CanaryReport {
  const b = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
  const target = b.target === 'worker' || b.target === 'fly' ? b.target : null;
  const project_id = text(b.project_id, 80);
  const from = text(b.from, 80);
  if (!target || project_id === '' || from === '') throw invalid('project_id, target (worker|fly) and from are required.');
  const reasons = Array.isArray(b.reasons) ? b.reasons.map((r) => text(r, 300)).filter((r) => r !== '').slice(0, 10) : [];
  if (reasons.length === 0) throw invalid('reasons must name at least one SLO breach.');
  return {
    project_id, target, from, reasons, app: text(b.app, 80), url: text(b.url, 300), to: text(b.to, 80),
    rolled_back: b.rolled_back === true, rolled_back_to: text(b.rolled_back_to, 120),
    samples: typeof b.samples === 'number' && Number.isFinite(b.samples) ? Math.max(0, Math.floor(b.samples)) : 0,
  };
}

export function canaryDescription(r: CanaryReport): string {
  const where = r.target === 'worker' ? 'Cloudflare Worker' : `Fly app ${r.app}`;
  return clip([
    `Canary sau phát hành phát hiện bản \`${r.from}\` (${where}, dự án ${r.project_id}) vi phạm SLO trong cửa sổ theo dõi (${r.samples} lần kiểm ${r.url}).`,
    '',
    '**Lý do:**', ...r.reasons.map((x) => `- ${x}`), '',
    r.rolled_back
      ? `**Đã tự động lùi về bản trước** \`${r.rolled_back_to || r.to}\`. Cần tìm nguyên nhân ở bản \`${r.from}\` trước khi phát hành lại.`
      : `**Tự động lùi bản THẤT BẠI** (bản trước: \`${r.to}\`): production đang chạy bản lỗi, cần lùi bản bằng tay ngay.`,
  ].join('\n'), 19_000);
}

const openIncident = async (env: Env, key: string): Promise<number | null> => {
  const marks = TERMINAL_STATUSES.map(() => '?').join(', ');
  const row = await env.DB.prepare(`SELECT id FROM requests WHERE origin_key = ? AND origin = 'ai_upgrade' AND status NOT IN (${marks}) ORDER BY id LIMIT 1`)
    .bind(key, ...TERMINAL_STATUSES).first<{ id: number }>();
  return row?.id ?? null;
};

/** Files (or finds) the incident of a bad deploy; a second report of the same version reuses the open one. */
export async function fileCanaryIncident(env: Env, body: unknown): Promise<{ request: string; reused: boolean; rolled_back: boolean }> {
  const report = parseCanaryReport(body);
  const key = `canary:${report.project_id}:${report.target}:${report.app}:${report.from}`;
  const existing = await openIncident(env, key);
  if (existing !== null) return { request: requestCode(existing), reused: true, rolled_back: report.rolled_back };
  const pending: Promise<unknown>[] = [];
  const ctx: Ctx = { env, actor: POST_RELEASE_ACTOR, defer: (work) => { pending.push(work); } };
  const created = await createRequest(ctx, {
    project_id: report.project_id, type: 'bug', severity: 'critical', priority: 'urgent',
    title: clip(`Canary: bản ${report.from} của ${report.project_id} ${report.rolled_back ? 'đã tự lùi bản' : 'lỗi, tự lùi bản thất bại'}`, 150),
    description: canaryDescription(report),
  }, { origin: 'ai_upgrade', originKey: key, approveNow: true });
  for (const outcome of await Promise.allSettled(pending)) {
    if (outcome.status === 'rejected') console.error(JSON.stringify({ event: 'canary_incident_side_effect_failed', request: requestCode(created.id), error: outcome.reason instanceof Error ? outcome.reason.message : String(outcome.reason) }));
  }
  return { request: requestCode(created.id), reused: false, rolled_back: report.rolled_back };
}
