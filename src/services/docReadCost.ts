import { forbidden, invalid } from '../env';
import type { Ctx } from './context';
import { getSetting } from './settings';
import { logWork } from './work';
import type { WorkLogDto } from '../shared';

/** Per-project cost of document reading (RT-1690, ADR 0176): sums doc_read_usage; the owner or the iMac only, like the keys. */

/** Same setting the measured-AI cost uses (measuredAi.ts); this default applies when the setting is empty. */
export const USD_VND_SETTING = 'cost_usd_vnd';
export const DEFAULT_USD_VND = 25_500;

const OUTCOMES = ['ok', 'low_confidence', 'unreadable', 'error'] as const;

function assertManage(ctx: Ctx): void {
  if (ctx.actor.kind !== 'owner' && ctx.actor.id !== 'agent:imac') throw forbidden('Only the owner or the iMac may read document-reading costs.');
}

function monthRange(month: unknown): { month: string; from: string; to: string } {
  if (typeof month !== 'string' || !/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) throw invalid('month must be YYYY-MM.');
  const [y, m] = month.split('-').map(Number) as [number, number];
  const next = m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, '0')}`;
  return { month, from: `${month}-01T00:00:00.000Z`, to: `${next}-01T00:00:00.000Z` };
}

export interface DocReadCostRow {
  project_id: string; hotel: string; calls: number; ok: number; low_confidence: number; unreadable: number; error: number;
  fresh_tokens: number; output_tokens: number; cost_usd: number;
}

export async function docReadCostByProject(ctx: Ctx, input: { month?: unknown; project_id?: unknown }): Promise<{ month: string; rows: DocReadCostRow[]; total_usd: number }> {
  assertManage(ctx);
  const { month, from, to } = monthRange(input.month);
  const project = typeof input.project_id === 'string' && input.project_id ? input.project_id : null;
  const { results } = await ctx.env.DB.prepare(
    `SELECT project_id, hotel, COUNT(*) AS calls,
            ${OUTCOMES.map((o) => `SUM(CASE WHEN outcome = '${o}' THEN 1 ELSE 0 END) AS ${o}`).join(', ')},
            SUM(fresh_tokens) AS fresh_tokens, SUM(output_tokens) AS output_tokens, SUM(cost_usd) AS cost_usd
     FROM doc_read_usage WHERE created_at >= ? AND created_at < ? ${project ? 'AND project_id = ?' : ''}
     GROUP BY project_id, hotel ORDER BY project_id, hotel`,
  ).bind(...(project ? [from, to, project] : [from, to])).all<DocReadCostRow>();
  return { month, rows: results, total_usd: results.reduce((t, r) => t + r.cost_usd, 0) };
}

/**
 * Writes the month's document-reading cost of one project as one 'ai' work-log line, converted at the USD-VND setting.
 * Idempotent: the key doc-read-YYYY-MM-project returns the first line on a repeat. Nothing is written for a month with no cost.
 */
export async function logDocReadCost(ctx: Ctx, input: { month?: unknown; project_id?: unknown }): Promise<{ logged: boolean; usd: number; usd_vnd: number; work_log: WorkLogDto | null }> {
  assertManage(ctx);
  const projectId = typeof input.project_id === 'string' ? input.project_id : '';
  if (!projectId) throw invalid('project_id is required.');
  const { month, rows } = await docReadCostByProject(ctx, { month: input.month, project_id: projectId });
  const usd = rows.reduce((t, r) => t + r.cost_usd, 0);
  const rate = Number(await getSetting(ctx.env, USD_VND_SETTING));
  const usdVnd = Number.isFinite(rate) && rate > 0 ? rate : DEFAULT_USD_VND;
  if (usd <= 0) return { logged: false, usd, usd_vnd: usdVnd, work_log: null };
  const calls = rows.reduce((t, r) => t + r.calls, 0);
  const work = await logWork(ctx, {
    project_id: projectId, kind: 'ai', month,
    description: `Document reading ${month}: ${calls} calls, ${usd.toFixed(4)} USD x ${usdVnd}`,
    amount_vnd: Math.round(usd * usdVnd),
  }, `doc-read-${month}-${projectId}`);
  return { logged: true, usd, usd_vnd: usdVnd, work_log: work };
}
