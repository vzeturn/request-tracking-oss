import { roadmapArtifactUrl } from '../deployment';
import { forbidden, type Env } from '../env';
import type { Ctx } from './context';

/**
 * Living roadmap (RT-0556): stages and items in D1, item status computed from the linked requests on every read, so
 * the page and the weekly self-improvement run always see live progress. The weekly run appends items and opens the
 * next stage when the last one runs low (see selfImprove.ts), so the roadmap never runs dry.
 */

export const ROADMAP_PROJECT = 'request-tracking';
/** The last stage is "low" below this many unfinished items: the weekly run must open the next stage. */
export const MIN_OPEN_LAST_STAGE = 3;
/** Roadmap items the weekly run may approve itself per week; the rest wait for the owner. */
export const MAX_AUTO_ROADMAP = 3;

export type ItemStatus = 'done' | 'doing' | 'wait' | 'todo' | 'proposed' | 'new';
export const ITEM_STATUS_LABEL: Record<ItemStatus, string> = {
  done: 'xong', doing: 'đang làm', wait: 'đang chờ', todo: 'chưa bắt đầu', proposed: 'chờ duyệt', new: 'chưa có yêu cầu',
};
const DONE = new Set(['accepted', 'delivered', 'cancelled', 'rejected', 'merged']);

export interface LinkedRequest { id: number; title: string; status: string; waiting_on: string }
export interface RoadmapItem {
  id: number; seq: number; text: string; tags: string[]; origin: string; evidence: string;
  requests: LinkedRequest[]; status: ItemStatus; waiting_on: string;
}
export interface RoadmapStage {
  id: number; seq: number; name: string; horizon: string; theme: string; gate: string; origin: string;
  items: RoadmapItem[]; done: number; total: number;
}
export interface Roadmap {
  stages: RoadmapStage[];
  /** Open requests of the hub's own project that no roadmap item links (hub operations). */
  off_roadmap: LinkedRequest[];
  done: number; total: number;
  /** seq of the first stage with unfinished items, or null when everything is done. */
  current_stage: number | null;
  /** The last stage has fewer than MIN_OPEN_LAST_STAGE unfinished items. */
  needs_next_stage: boolean;
}

/** done when every linked request is finished; otherwise the most active state among the open ones. */
export function itemStatus(requests: LinkedRequest[]): { status: ItemStatus; waiting_on: string } {
  if (requests.length === 0) return { status: 'new', waiting_on: '' };
  const open = requests.filter((r) => !DONE.has(r.status));
  if (open.length === 0) return { status: 'done', waiting_on: '' };
  if (open.some((r) => r.status === 'in_progress' && !r.waiting_on)) return { status: 'doing', waiting_on: '' };
  const waiting = open.find((r) => r.status === 'in_progress' && r.waiting_on);
  if (waiting) return { status: 'wait', waiting_on: waiting.waiting_on };
  if (open.some((r) => r.status === 'approved')) return { status: 'todo', waiting_on: '' };
  return { status: 'proposed', waiting_on: '' };
}

const parseList = <T>(raw: unknown): T[] => {
  try {
    const v: unknown = JSON.parse(String(raw ?? '[]'));
    return Array.isArray(v) ? v as T[] : [];
  } catch (error) {
    console.warn(JSON.stringify({ event: 'roadmap_list_unreadable', error: String(error) }));
    return [];
  }
};

interface StageRow { id: number; seq: number; name: string; horizon: string; theme: string; gate: string; origin: string }
interface ItemRow { id: number; stage_id: number; seq: number; text: string; tags: string; request_ids: string; origin: string; evidence: string }

export async function loadRoadmap(env: Env): Promise<Roadmap> {
  const [stages, items] = await Promise.all([
    env.DB.prepare('SELECT id, seq, name, horizon, theme, gate, origin FROM roadmap_stages ORDER BY seq').all<StageRow>(),
    env.DB.prepare('SELECT id, stage_id, seq, text, tags, request_ids, origin, evidence FROM roadmap_items ORDER BY stage_id, seq, id').all<ItemRow>(),
  ]);
  const linked = new Set(items.results.flatMap((i) => parseList<number>(i.request_ids).filter(Number.isInteger)));
  const byId = new Map<number, LinkedRequest>();
  const ids = [...linked];
  for (let i = 0; i < ids.length; i += 90) {
    const chunk = ids.slice(i, i + 90);
    const { results } = await env.DB.prepare(
      `SELECT id, title, status, waiting_on FROM requests WHERE id IN (${chunk.map(() => '?').join(', ')})`,
    ).bind(...chunk).all<LinkedRequest>();
    for (const r of results) byId.set(r.id, { id: r.id, title: r.title, status: r.status, waiting_on: r.waiting_on ?? '' });
  }
  const { results: open } = await env.DB.prepare(
    `SELECT id, title, status, waiting_on FROM requests WHERE project_id = ? AND status IN ('approved', 'in_progress') ORDER BY id`,
  ).bind(ROADMAP_PROJECT).all<LinkedRequest>();
  const built: RoadmapStage[] = stages.results.map((s) => {
    const stageItems = items.results.filter((i) => i.stage_id === s.id).map((i): RoadmapItem => {
      const requests = parseList<number>(i.request_ids).flatMap((id) => byId.get(id) ?? []);
      const st = itemStatus(requests);
      const ids = parseList<number>(i.request_ids);
      const text = i.text || requests[0]?.title || ids.map((id) => `RT-${String(id).padStart(4, '0')}`).join(', ');
      return { id: i.id, seq: i.seq, text, tags: parseList<string>(i.tags), origin: i.origin, evidence: i.evidence, requests, ...st };
    });
    const done = stageItems.filter((i) => i.status === 'done').length;
    return { ...s, items: stageItems, done, total: stageItems.length };
  });
  const last = built.at(-1);
  return {
    stages: built,
    off_roadmap: open.filter((r) => !linked.has(r.id)).map((r) => ({ ...r, waiting_on: r.waiting_on ?? '' })),
    done: built.reduce((n, s) => n + s.done, 0),
    total: built.reduce((n, s) => n + s.total, 0),
    current_stage: built.find((s) => s.done < s.total)?.seq ?? null,
    needs_next_stage: !last || last.total - last.done < MIN_OPEN_LAST_STAGE,
  };
}

/** The roadmap as text for the weekly self-improvement prompt. */
export function roadmapText(rm: Roadmap): string {
  if (rm.stages.length === 0) return 'Chưa có lộ trình.';
  const lines = [`Tiến độ: ${rm.done}/${rm.total} việc xong; chặng hiện tại: ${rm.current_stage ?? 'tất cả đã xong'}.`];
  for (const s of rm.stages) {
    lines.push('', `## Chặng ${s.seq} (seq ${s.seq}) · ${s.horizon} · ${s.theme} — ${s.done}/${s.total} xong${s.gate ? ` · điều kiện: ${s.gate}` : ''}`);
    for (const i of s.items) {
      const codes = i.requests.map((r) => `RT-${String(r.id).padStart(4, '0')}`).join(', ') || 'chưa có yêu cầu';
      lines.push(`- [${ITEM_STATUS_LABEL[i.status]}${i.waiting_on ? ` · chờ ${i.waiting_on}` : ''}] ${i.text} (${codes}) ${i.tags.map((t) => `\`${t}\``).join(' ')}`);
    }
  }
  if (rm.needs_next_stage) {
    lines.push('', `CHẶNG CUỐI CÒN DƯỚI ${MIN_OPEN_LAST_STAGE} VIỆC CHƯA XONG: bắt buộc mở chặng kế tiếp (next_stage) và đề xuất ít nhất ${MIN_OPEN_LAST_STAGE} việc cho chặng đó (roadmap_stage = -1).`);
  }
  return lines.join('\n');
}

/** Opens the next stage after the last one; returns its seq. */
export async function addStage(env: Env, stage: { name: string; horizon: string; theme: string; gate: string }, now: number): Promise<number> {
  const last = await env.DB.prepare('SELECT MAX(seq) AS seq FROM roadmap_stages').first<{ seq: number | null }>();
  const seq = (last?.seq ?? -1) + 1;
  await env.DB.prepare(
    "INSERT INTO roadmap_stages (seq, name, horizon, theme, gate, origin, created_at) VALUES (?, ?, ?, ?, ?, 'ai', ?)",
  ).bind(seq, stage.name.slice(0, 80) || `Chặng ${seq}`, stage.horizon.slice(0, 80), stage.theme.slice(0, 200), stage.gate.slice(0, 300), new Date(now).toISOString()).run();
  return seq;
}

/** Appends an item to the stage with that seq; false when no such stage. */
export async function addItem(env: Env, stageSeq: number, item: { text: string; tags: string[]; requestIds: number[]; evidence: string; origin?: 'ai' | 'owner' }, now: number): Promise<boolean> {
  const stage = await env.DB.prepare('SELECT id FROM roadmap_stages WHERE seq = ?').bind(stageSeq).first<{ id: number }>();
  if (!stage) return false;
  const next = await env.DB.prepare('SELECT COALESCE(MAX(seq), -1) + 1 AS seq FROM roadmap_items WHERE stage_id = ?').bind(stage.id).first<{ seq: number }>();
  await env.DB.prepare(
    'INSERT INTO roadmap_items (stage_id, seq, text, tags, request_ids, origin, evidence, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
  ).bind(stage.id, next?.seq ?? 0, item.text.slice(0, 300), JSON.stringify(item.tags.slice(0, 8).map((t) => t.slice(0, 60))),
    JSON.stringify(item.requestIds), item.origin ?? 'ai', item.evidence.slice(0, 1000), new Date(now).toISOString()).run();
  return true;
}

/**
 * The roadmap for the owner's page and for agents (MCP get_roadmap); partners and viewers never see it. Carries the
 * deployment's shareable copy (var ROADMAP_ARTIFACT_URL; '' = none).
 */
export async function roadmapView(ctx: Ctx): Promise<Roadmap & { artifact_url: string }> {
  if (ctx.actor.kind !== 'owner' && ctx.actor.kind !== 'agent') throw forbidden();
  return { ...(await loadRoadmap(ctx.env)), artifact_url: roadmapArtifactUrl(ctx.env) };
}
