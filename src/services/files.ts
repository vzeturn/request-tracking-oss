import { forbidden, invalid, notFound, nowIso } from '../env';
import type { AttachmentDto } from '../shared';
import { eventStmt, isStaff, type Ctx } from './context';
import { loadRow } from './requests';

export const MAX_FILE_BYTES = 15 * 1024 * 1024;
export const MAX_FILES_PER_REQUEST = 60;

/** Extension → content type we store and serve. Anything else is refused, whatever the browser claims. */
const ALLOWED: Record<string, string> = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp',
  pdf: 'application/pdf', txt: 'text/plain; charset=utf-8', csv: 'text/csv; charset=utf-8', log: 'text/plain; charset=utf-8',
  json: 'application/json', md: 'text/plain; charset=utf-8',
  doc: 'application/msword', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ppt: 'application/vnd.ms-powerpoint', pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  zip: 'application/zip', mp4: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm',
};
export const ALLOWED_EXTENSIONS = Object.keys(ALLOWED);

/** Types a browser may render in place; everything else is always a download. */
const INLINE = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'application/pdf', 'video/mp4', 'video/webm']);

function safeName(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? 'file';
  return base.replace(/[\u0000-\u001f"<>|:*?]/g, '_').slice(0, 150) || 'file';
}

export async function uploadAttachment(
  ctx: Ctx, requestId: number, file: File, forComment: boolean,
): Promise<AttachmentDto> {
  if (ctx.actor.kind === 'viewer') throw forbidden();
  const row = await loadRow(ctx, requestId);
  // Files of the request itself follow the same rule as its text; files for a comment are always welcome.
  if (!forComment && !isStaff(ctx) && !['submitted', 'needs_info'].includes(row.status as string)) {
    throw forbidden('Yêu cầu đã được duyệt: hãy gửi tệp kèm theo bình luận.');
  }
  const filename = safeName(file.name);
  const extension = filename.includes('.') ? filename.split('.').pop()!.toLowerCase() : '';
  const contentType = ALLOWED[extension];
  if (!contentType) {
    throw invalid(`Loại tệp .${extension || '?'} không được hỗ trợ. Cho phép: ${ALLOWED_EXTENSIONS.join(', ')}.`);
  }
  if (file.size === 0) throw invalid('Tệp rỗng.');
  if (file.size > MAX_FILE_BYTES) throw invalid('Tệp vượt quá 15 MB.');
  const db = ctx.env.DB;
  const count = await db.prepare('SELECT COUNT(*) AS n FROM attachments WHERE request_id = ?').bind(requestId).first<{ n: number }>();
  if ((count?.n ?? 0) >= MAX_FILES_PER_REQUEST) throw invalid(`Mỗi yêu cầu tối đa ${MAX_FILES_PER_REQUEST} tệp.`);

  const id = crypto.randomUUID();
  const key = `requests/${requestId}/${id}.${extension}`;
  const at = nowIso();
  await ctx.env.FILES.put(key, file.stream(), { httpMetadata: { contentType } });
  try {
    const stmts = [
      db.prepare(
        `INSERT INTO attachments (id, request_id, comment_id, draft, filename, content_type, size, r2_key, uploaded_by, created_at)
         VALUES (?, ?, NULL, ?, ?, ?, ?, ?, ?, ?)`,
      ).bind(id, requestId, forComment ? 1 : 0, filename, contentType, file.size, key, ctx.actor.id, at),
    ];
    if (!forComment) stmts.push(eventStmt(ctx, requestId, 'file_added', filename, at));
    await db.batch(stmts);
  } catch (error) {
    // The row is the source of truth; an object without a row would be an orphan nobody can see or delete.
    await ctx.env.FILES.delete(key);
    throw error;
  }
  return {
    id, request_id: requestId, comment_id: null, filename, content_type: contentType, size: file.size,
    uploaded_by: ctx.actor.id, created_at: at,
  };
}

export async function openAttachment(ctx: Ctx, id: string, download: boolean): Promise<Response> {
  const row = await ctx.env.DB.prepare(
    `SELECT a.*, COALESCE(c.internal, 0) AS internal FROM attachments a LEFT JOIN comments c ON c.id = a.comment_id WHERE a.id = ?`,
  ).bind(id).first<Record<string, unknown>>();
  if (!row) throw notFound('Không tìm thấy tệp');
  if (row.internal === 1 && !isStaff(ctx)) throw notFound('Không tìm thấy tệp');
  if (row.draft === 1 && row.uploaded_by !== ctx.actor.id) throw notFound('Không tìm thấy tệp');
  // The file is as visible as its request: a partner cannot open another organisation's files by id.
  if (!isStaff(ctx) && row.request_id !== null) await loadRow(ctx, row.request_id as number);
  const object = await ctx.env.FILES.get(row.r2_key as string);
  if (!object) throw notFound('Tệp không còn trong kho lưu trữ');
  await logAccess(ctx, id, (row.request_id as number) ?? null);
  const contentType = row.content_type as string;
  const inline = !download && INLINE.has(contentType);
  const encoded = encodeURIComponent(row.filename as string);
  return new Response(object.body, {
    headers: {
      'Content-Type': contentType,
      'Content-Length': String(object.size),
      'Content-Disposition': `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encoded}`,
      'Cache-Control': 'private, max-age=3600',
      'X-Content-Type-Options': 'nosniff',
      // An uploaded file never runs script or loads anything in our origin.
      'Content-Security-Policy': "default-src 'none'; img-src 'self'; media-src 'self'; style-src 'unsafe-inline'; sandbox",
    },
  });
}

/**
 * Who opened which file (RT-0396): evidence pictures may show a guest's personal data (PDPL 2025, ND 356/2025), so
 * every opening is logged, one row per file, person and hour. A failed log never hides the file from its reader.
 */
async function logAccess(ctx: Ctx, attachmentId: string, requestId: number | null): Promise<void> {
  const at = nowIso();
  try {
    await ctx.env.DB.prepare(
      `INSERT OR IGNORE INTO file_access (attachment_id, request_id, actor_id, actor_name, hour, created_at) VALUES (?, ?, ?, ?, ?, ?)`,
    ).bind(attachmentId, requestId, ctx.actor.id, ctx.actor.name, at.slice(0, 13), at).run();
  } catch (error) {
    console.warn(JSON.stringify({ event: 'file_access_log_failed', attachment: attachmentId, error: String(error) }));
  }
}

export async function deleteAttachment(ctx: Ctx, id: string): Promise<void> {
  const db = ctx.env.DB;
  const row = await db.prepare('SELECT * FROM attachments WHERE id = ?').bind(id).first<Record<string, unknown>>();
  if (!row) throw notFound('Không tìm thấy tệp');
  const requestId = row.request_id as number;
  const mine = row.uploaded_by === ctx.actor.id;
  if (ctx.actor.kind !== 'owner') {
    if (!mine) throw forbidden();
    const request = await loadRow(ctx, requestId);
    // A posted file is part of the record; the uploader can only remove drafts or files of a still-editable request.
    const editable = ['submitted', 'needs_info'].includes(request.status as string) && row.comment_id === null;
    if (row.draft !== 1 && !editable) throw forbidden('Tệp đã thuộc hồ sơ yêu cầu nên không xóa được.');
  }
  const at = nowIso();
  const stmts = [db.prepare('DELETE FROM attachments WHERE id = ?').bind(id)];
  if (row.draft !== 1) stmts.push(eventStmt(ctx, requestId, 'file_removed', row.filename as string, at));
  await db.batch(stmts);
  await ctx.env.FILES.delete(row.r2_key as string);
}

/** For the agent: the bytes of an attachment (screenshots mostly), capped so a tool result stays reasonable. */
export async function readAttachment(
  ctx: Ctx, id: string, maxBytes: number,
): Promise<{ filename: string; content_type: string; size: number; bytes: ArrayBuffer | null }> {
  const row = await ctx.env.DB.prepare('SELECT * FROM attachments WHERE id = ? AND draft = 0').bind(id).first<Record<string, unknown>>();
  if (!row) throw notFound('Không tìm thấy tệp');
  const meta = { filename: row.filename as string, content_type: row.content_type as string, size: row.size as number };
  if (meta.size > maxBytes) return { ...meta, bytes: null };
  const object = await ctx.env.FILES.get(row.r2_key as string);
  if (!object) throw notFound('Tệp không còn trong kho lưu trữ');
  return { ...meta, bytes: await object.arrayBuffer() };
}
