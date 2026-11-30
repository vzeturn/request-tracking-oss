import { invalid, notFound, nowIso } from '../env';
import type { Ctx } from './context';

export interface SavedView { id: number; name: string; query: string; created_at: string }

export const MAX_VIEWS = 30;
const MAX_NAME = 60;
const MAX_QUERY = 1000;

type Row = Record<string, unknown>;
const toView = (row: Row): SavedView => ({ id: row.id as number, name: row.name as string, query: row.query as string, created_at: row.created_at as string });

export async function listViews(ctx: Ctx): Promise<SavedView[]> {
  const { results } = await ctx.env.DB.prepare('SELECT id, name, query, created_at FROM saved_views WHERE user_email = ? ORDER BY name COLLATE NOCASE')
    .bind(ctx.actor.id).all<Row>();
  return results.map(toView);
}

/** Saves (or replaces, when the name is taken) a named query string of the request list. */
export async function saveView(ctx: Ctx, input: { name?: unknown; query?: unknown }): Promise<SavedView> {
  const name = typeof input.name === 'string' ? input.name.trim() : '';
  if (name.length < 1 || name.length > MAX_NAME) throw invalid(`Tên chế độ xem phải từ 1 đến ${MAX_NAME} ký tự.`);
  const query = typeof input.query === 'string' ? input.query : '';
  if (query.length > MAX_QUERY) throw invalid(`Bộ lọc quá dài (tối đa ${MAX_QUERY} ký tự).`);
  const taken = await ctx.env.DB.prepare('SELECT COUNT(*) AS n FROM saved_views WHERE user_email = ? AND name = ?').bind(ctx.actor.id, name).first<{ n: number }>();
  if (!taken?.n) {
    const total = await ctx.env.DB.prepare('SELECT COUNT(*) AS n FROM saved_views WHERE user_email = ?').bind(ctx.actor.id).first<{ n: number }>();
    if ((total?.n ?? 0) >= MAX_VIEWS) throw invalid(`Tối đa ${MAX_VIEWS} chế độ xem đã lưu.`);
  }
  const row = await ctx.env.DB.prepare(
    `INSERT INTO saved_views (user_email, name, query, created_at) VALUES (?, ?, ?, ?)
     ON CONFLICT (user_email, name) DO UPDATE SET query = excluded.query
     RETURNING id, name, query, created_at`,
  ).bind(ctx.actor.id, name, query, nowIso()).first<Row>();
  if (!row) throw invalid('Không lưu được chế độ xem.');
  return toView(row);
}

export async function deleteView(ctx: Ctx, id: number): Promise<void> {
  const result = await ctx.env.DB.prepare('DELETE FROM saved_views WHERE id = ? AND user_email = ?').bind(id, ctx.actor.id).run();
  if (!result.meta.changes) throw notFound();
}
