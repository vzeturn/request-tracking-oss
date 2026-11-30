import { forbidden, invalid, notFound, nowIso, type Env } from '../env';
import type { Ctx } from './context';

/**
 * Personal data rights (Luật 91/2025/QH15, Nghị định 356/2025/NĐ-CP): a person sees and downloads what RT keeps about
 * them, and asks for deletion. A deletion request is only recorded; the owner decides what is erased or kept.
 */

export interface PrivacyRequest { id: number; user_email: string; kind: 'export' | 'deletion'; status: string; note: string; created_at: string; closed_at: string }

export interface MyData {
  generated_at: string;
  user: Record<string, unknown> | null;
  sessions: Record<string, unknown>[];
  requests: Record<string, unknown>[];
  comments: Record<string, unknown>[];
  /** Set when comments are left out because the display name is shared and they cannot be attributed safely. */
  comments_note?: string;
  privacy_requests: PrivacyRequest[];
  /** Chat intake conversations (RT-0369): what the person and the assistant said, and the request it created. */
  chat_sessions: { id: number; created_at: string; request_id: number | null; transcript: unknown }[];
}

const NOTE_MAX = 500;
const REQUEST_COLUMNS = 'id, user_email, kind, status, note, created_at, closed_at';

function self(ctx: Ctx): string {
  // Only a signed-in person has personal data here; the coding agent and Discord stand-ins have no account.
  if (ctx.actor.kind === 'agent' || ctx.actor.id.includes(':')) throw forbidden();
  return ctx.actor.id;
}

async function rows<T>(env: Env, sql: string, ...params: unknown[]): Promise<T[]> {
  const { results } = await env.DB.prepare(sql).bind(...params).all<T>();
  return results;
}

/** A stored transcript as messages; an unreadable one is exported as its raw text rather than dropped. */
function transcriptOf(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch (error) {
    console.error(JSON.stringify({ event: 'privacy_transcript_unreadable', error: String(error) }));
    return text;
  }
}

/** The person's own data. Session tokens and their hashes are never selected. */
export async function myData(ctx: Ctx): Promise<MyData> {
  const email = self(ctx);
  const [user] = await rows<Record<string, unknown>>(ctx.env, 'SELECT email, name, org, role, active, created_at FROM users WHERE email = ?', email);
  // Comments carry only the display name: with a shared name they could belong to someone else, so none are shown.
  const sameName = await ctx.env.DB.prepare('SELECT COUNT(*) AS n FROM users WHERE name = ?').bind(ctx.actor.name).first<{ n: number }>();
  const ambiguous = (sameName?.n ?? 0) > 1;
  return {
    ...(ambiguous ? { comments_note: 'Comments are omitted: another account shares your display name, so they cannot be attributed to you safely. Ask the owner for a manual export.' } : {}),
    generated_at: nowIso(),
    user: user ?? null,
    sessions: await rows(ctx.env,
      `SELECT kind, label, created_at, expires_at, last_seen_at, revoked_at FROM sessions WHERE email = ? ORDER BY id DESC`, email),
    requests: await rows(ctx.env,
      `SELECT ('RT-' || printf('%04d', id)) AS code, title, status, created_at FROM requests WHERE requester_email = ? ORDER BY id DESC`, email),
    // Comments store the display name, not the e-mail, so match name + role and keep a partner inside their own organisation.
    comments: ambiguous ? [] : await rows(ctx.env,
      `SELECT ('RT-' || printf('%04d', c.request_id)) AS request_code, c.created_at, c.body
         FROM comments c JOIN requests r ON r.id = c.request_id JOIN projects p ON p.id = r.project_id
        WHERE c.author = ? AND c.author_kind = ? AND c.internal = 0 AND (? = 'owner' OR p.org = ?) ORDER BY c.id DESC`,
      ctx.actor.name, ctx.actor.kind, ctx.actor.kind, ctx.actor.org ?? ''),
    privacy_requests: await rows<PrivacyRequest>(ctx.env,
      `SELECT ${REQUEST_COLUMNS} FROM privacy_requests WHERE user_email = ? ORDER BY id DESC`, email),
    chat_sessions: (await rows<{ id: number; created_at: string; request_id: number | null; transcript: string }>(ctx.env,
      'SELECT id, created_at, request_id, transcript FROM chat_sessions WHERE user_email = ? ORDER BY id DESC', email))
      .map((row) => ({ ...row, transcript: transcriptOf(row.transcript) })),
  };
}

async function record(ctx: Ctx, email: string, kind: 'export' | 'deletion', note: string): Promise<{ row: PrivacyRequest; created: boolean }> {
  const result = await ctx.env.DB.prepare(
    `INSERT INTO privacy_requests (user_email, kind, status, note, created_at) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT DO NOTHING`,
  ).bind(email, kind, kind === 'export' ? 'done' : 'open', note, nowIso()).run();
  const created = result.meta.changes > 0;
  // A lost race against the unique open-deletion index reads back the request that won.
  const row = created
    ? await ctx.env.DB.prepare(`SELECT ${REQUEST_COLUMNS} FROM privacy_requests WHERE id = ?`).bind(result.meta.last_row_id).first<PrivacyRequest>()
    : await ctx.env.DB.prepare(
      `SELECT ${REQUEST_COLUMNS} FROM privacy_requests WHERE user_email = ? AND kind = ? AND status = 'open' ORDER BY id LIMIT 1`,
    ).bind(email, kind).first<PrivacyRequest>();
  return { row: row!, created }; // Either the row just inserted or the open one that blocked it.
}

/** The same data as a JSON download; each download is logged as an 'export' row. */
export async function exportResponse(ctx: Ctx): Promise<Response> {
  const email = self(ctx);
  const data = await myData(ctx);
  await record(ctx, email, 'export', '');
  const date = data.generated_at.slice(0, 10);
  return new Response(JSON.stringify(data, null, 2), {
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'content-disposition': `attachment; filename="rt-my-data-${date}.json"`,
      'cache-control': 'private, no-store',
    },
  });
}

/** Records a deletion request. One stays open per person: asking again returns it. Nothing is erased here. */
export async function requestDeletion(ctx: Ctx, input: { note?: unknown }): Promise<{ request: PrivacyRequest; created: boolean }> {
  const email = self(ctx);
  const note = typeof input.note === 'string' ? input.note.trim() : '';
  if (note.length > NOTE_MAX) throw invalid(`Ghi chú tối đa ${NOTE_MAX} ký tự.`, { note: `Tối đa ${NOTE_MAX} ký tự.` });
  const open = await ctx.env.DB.prepare(
    `SELECT ${REQUEST_COLUMNS} FROM privacy_requests WHERE user_email = ? AND kind = 'deletion' AND status = 'open' ORDER BY id LIMIT 1`,
  ).bind(email).first<PrivacyRequest>();
  if (open) return { request: open, created: false };
  const { row: request, created } = await record(ctx, email, 'deletion', note);
  if (!created) return { request, created: false };
  // The owner sees it on the Privacy page; the structured log line lets an alert hook pick it up as well.
  console.warn(JSON.stringify({ event: 'privacy_deletion_requested', id: request.id, user_email: email }));
  return { request, created: true };
}

/** Owner only: every privacy request, open deletion requests first. */
export async function listPrivacyRequests(ctx: Ctx): Promise<PrivacyRequest[]> {
  if (ctx.actor.kind !== 'owner') throw forbidden();
  return rows<PrivacyRequest>(ctx.env,
    `SELECT ${REQUEST_COLUMNS} FROM privacy_requests ORDER BY (kind = 'deletion' AND status = 'open') DESC, id DESC LIMIT 200`);
}

/** Owner only: marks a deletion request handled. The row stays as the audit trail. */
export async function closePrivacyRequest(ctx: Ctx, id: number, input: { note?: unknown }): Promise<PrivacyRequest> {
  if (ctx.actor.kind !== 'owner') throw forbidden();
  const note = typeof input.note === 'string' ? input.note.trim() : '';
  if (note.length > NOTE_MAX) throw invalid(`Ghi chú tối đa ${NOTE_MAX} ký tự.`, { note: `Tối đa ${NOTE_MAX} ký tự.` });
  const row = await ctx.env.DB.prepare(`SELECT ${REQUEST_COLUMNS} FROM privacy_requests WHERE id = ? AND kind = 'deletion'`).bind(id).first<PrivacyRequest>();
  if (!row) throw notFound('Không tìm thấy yêu cầu xoá dữ liệu.');
  if (row.status !== 'open') return row;
  const merged = [row.note, note ? `[${ctx.actor.id}] ${note}` : `[${ctx.actor.id}] closed`].filter(Boolean).join('\n');
  const at = nowIso();
  await ctx.env.DB.prepare(`UPDATE privacy_requests SET status = 'done', closed_at = ?, note = ? WHERE id = ?`).bind(at, merged, id).run();
  return { ...row, status: 'done', closed_at: at, note: merged };
}
