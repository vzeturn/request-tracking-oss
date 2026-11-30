import { billedOrg } from '../deployment';
import type { Env } from '../env';
import { measuredAi, type MeasuredAi } from './measuredAi';
import type { StatementIn, StatementLineIn } from './costModel';

/**
 * The cost page's source of truth for AI and for which project belongs to which organisation.
 *
 * - Statement projects are kept only when the project's organisation (projects table) is the one shown, so an SR view
 *   no longer lists the billed organisation's projects and the other way round.
 * - While a month is open the AI of every project is the hub's own measurement of coding sessions (iMac + cloud
 *   accounts, ADR 0066/0095), priced live up to now, instead of the frozen figure of the last calculator statement.
 *   It replaces the statement's AI line and is billed like it: a project whose statement lines are all waived (package)
 *   stays waived; any other project, SR's own included, is charged.
 */
export const AI_ITEM = 'Chi phí trí tuệ nhân tạo (AI) — theo mức sử dụng';
const isAiLine = (line: StatementLineIn): boolean => line.item.startsWith('Chi phí trí tuệ nhân tạo');

const HUB_PROJECT = 'request-tracking';
const DEVICE_ITEM = 'Chi phí vận hành thiết bị làm việc';

/** Share of the month's measured session work (list cost) that ran on the owner's own machine; cloud sessions use no device. */
async function deviceShare(env: Env, month: string): Promise<number | null> {
  const row = await env.DB.prepare(
    `SELECT COALESCE(SUM(CASE WHEN machine NOT LIKE 'cloud%' THEN list_cost_usd ELSE 0 END), 0) AS own, COALESCE(SUM(list_cost_usd), 0) AS total
       FROM ai_session_usage WHERE day LIKE ?1`,
  ).bind(`${month}-%`).first<{ own: number; total: number }>();
  return row && row.total > 0 ? row.own / row.total : null;
}

const nextMonthFirstDay = (month: string): string => {
  const [y, m] = month.split('-').map(Number) as [number, number];
  return m === 12 ? `${y + 1}-01-01` : `${y}-${String(m + 1).padStart(2, '0')}-01`;
};

/** First 8-hour slot that starts after `ms` (Vietnam time), as a day and a slot hour. */
export function firstSlotAfter(ms: number): { day: string; slot: number } {
  const vn = new Date(ms + 7 * 3600_000);
  const next = Math.floor(vn.getUTCHours() / 8) * 8 + 8;
  if (next < 24) return { day: vn.toISOString().slice(0, 10), slot: next };
  return { day: new Date(ms + 7 * 3600_000 + 24 * 3600_000).toISOString().slice(0, 10), slot: 0 };
}

export interface MonthAi { statement: StatementIn | null; ai: MeasuredAi | null; byRequest: Record<string, number> }

export async function withMeasuredAi(
  env: Env, payload: StatementIn | null, month: string, closed: boolean, org: string | null, today: string,
): Promise<MonthAi> {
  const projects = (await env.DB.prepare('SELECT id, name, org FROM projects').all<{ id: string; name: string; org: string }>()).results;
  const byId = new Map(projects.map((p) => [p.id, p]));
  const inOrg = (id: string, name: string): boolean => {
    if (org === null) return true;
    const project = byId.get(id) ?? projects.find((p) => p.name === name);
    // The statement is the billed organisation's: an unknown project shows there only.
    return project === undefined ? org === billedOrg(env) : project.org === org;
  };
  const base: StatementIn | null = payload
    ? { ...payload, projects: payload.projects.filter((p) => inOrg(p.id, p.name)) }
    : null;
  if (closed) return { statement: base, ai: null, byRequest: {} };

  const slot = today.startsWith(month) ? `${today}T24` : `${nextMonthFirstDay(month)}T00`;
  const ai = await measuredAi(env, slot, month);
  // The statement's AI lines already hold everything up to its own generation (the period before the hub measured it
  // itself, phase 1 onwards), so only the 8-hour slots that start after it are added to them.
  const generatedAt = Date.parse(payload?.generated_at ?? '');
  const from = Number.isFinite(generatedAt) ? firstSlotAfter(generatedAt) : null;
  const after = from ? await measuredAi(env, slot, month, from) : null;
  // Sessions that ran in the cloud use no work device: the device line only covers the owner's own machine share.
  const share = await deviceShare(env, month);
  const scaleDevice = (lines: StatementLineIn[]): StatementLineIn[] => share === null ? lines : lines.map((l) => l.item.startsWith(DEVICE_ITEM)
    ? { ...l, amount_vnd: Math.round(l.amount_vnd * share), basis: `${l.basis ?? ''} (×${share.toFixed(2)}: chỉ tính phần phiên chạy trên máy, phiên cloud = 0)`.trim() } : l);
  // Sessions that name no (known) project belong to the hub itself, so every organisation view adds up to the total.
  const fold = (by: Record<string, number>): Record<string, number> => {
    const res: Record<string, number> = {};
    for (const [id, v] of Object.entries(by)) { const k = byId.has(id) ? id : HUB_PROJECT; res[k] = (res[k] ?? 0) + v; }
    return res;
  };
  ai.by_project = fold(ai.by_project);
  if (after) after.by_project = fold(after.by_project);
  const out: StatementIn = base ?? { projects: [] };
  const list = out.projects.map((p) => ({ ...p, lines: scaleDevice(p.lines) }));
  let unassigned = 0;
  const projectIds = new Set([...Object.keys(ai.by_project), ...list.map((p) => p.id)]);
  for (const projectId of projectIds) {
    const frozen = list.find((p) => p.id === projectId)?.lines.find(isAiLine);
    // A project the statement already priced keeps that amount and gains the measured part after it; others are measured in full.
    const vnd = (frozen?.amount_vnd ?? 0) + (frozen ? (after?.by_project[projectId] ?? 0) : (ai.by_project[projectId] ?? 0));
    if (vnd <= 0) continue;
    // Sessions that name no project belong to the hub itself (RT HUB), so every organisation view adds up to the total.
    const project = byId.get(projectId);
    if (!project) { unassigned += vnd; continue; }
    if (org !== null && project.org !== org) continue;
    const at = list.findIndex((p) => p.id === projectId);
    const entry = at >= 0 ? list[at]! : { id: projectId, name: project.name, lines: [] as StatementLineIn[] };
    const others = entry.lines.filter((l) => !isAiLine(l));
    const wasCharged = entry.lines.find(isAiLine)?.charged;
    const packaged = entry.lines.length > 0 && !entry.lines.some((l) => l.charged !== false);
    const charged = wasCharged === undefined ? !packaged : wasCharged !== false;
    const line: StatementLineIn = {
      item: AI_ITEM, basis: frozen ? 'Từ giai đoạn đầu đến bảng tính + hub đo từ phiên (iMac + cloud) sau đó' : 'Hub đo từ phiên làm việc (iMac + cloud)', amount_vnd: vnd, charged,
    };
    const next = { ...entry, lines: [line, ...others] };
    if (at >= 0) list[at] = next; else list.push(next);
  }
  const services = out.services ?? { lines: [] };
  const extra = org === null && unassigned > 0
    ? [{ item: 'Chi phí AI chưa gán dự án', basis: 'Phiên không nêu dự án', amount_vnd: unassigned, charged: true }] : [];
  return {
    statement: { ...out, projects: list, services: { lines: [...services.lines.filter((l) => l.item !== 'Chi phí AI chưa gán dự án'), ...extra] } },
    ai, byRequest: ai.by_request,
  };
}
