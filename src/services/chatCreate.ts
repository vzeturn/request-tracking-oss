import type { IntakeDraftData } from '../ai/intake';
import { AppError, invalid, nowIso } from '../env';
import { requestCode, validateRequestInput, type RequestDetail } from '../shared';
import { eventStmt, type Ctx } from './context';
import { attachDriveFiles } from './chatDrive';
import {
  draftViews, publicRef, readDrafts, sessionRequests, type ChatDraftView, type ChatRequestRef, type ChatSessionRow, type CreatedRef, type StoredDraft,
} from './chatDrafts';
import { createRequest } from './requests';
import { withSimilar } from './requestSimilar';

/**
 * Creating requests from a chat conversation (RT-0369, RT-1690; ADR 0063). One conversation may create several: each
 * draft is claimed in chat_session_requests before its request is made, so a draft is created at most once.
 */
export const CHAT_CREATE_LIMITS = {
  /** Requests one person creates through the chat per day; the owner has no cap (RT-0616). */
  createsPerDay: 20,
  duplicateWindowMs: 10 * 60_000,
  /** A claim whose request was never made (the Worker died in between) frees its draft after this long. */
  staleClaimMs: 2 * 60_000,
} as const;

export interface ChatCreateResult {
  /** The last request this call created. */
  request: RequestDetail;
  session_id: number;
  /** Created by this call. */
  requests: ChatRequestRef[];
  drafts: ChatDraftView[];
  failed?: Array<{ key: string; error: string }>;
  drive_error?: string;
}

const unlimited = (ctx: Ctx): boolean => ctx.actor.kind === 'owner';

async function contentHash(draft: IntakeDraftData): Promise<string> {
  const norm = (value: string): string => value.normalize('NFC').toLowerCase().replace(/\s+/g, ' ').trim();
  const bytes = new TextEncoder().encode(`${norm(draft.title)}\n${norm(draft.description)}`);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

const alreadyCreated = (ref: CreatedRef): AppError =>
  new AppError(409, 'CHAT_DRAFT_CREATED', `Bản nháp này đã được tạo thành ${ref.code}.`, { request_id: String(ref.id) });

/** Which drafts this confirm creates: every ready one (`all`), the named one (`draft_key`), else the first ready one. */
function targetsOf(body: Record<string, unknown>, stored: StoredDraft[], created: CreatedRef[]): StoredDraft[] {
  if (stored.length === 0) throw invalid('Chưa có bản nháp để tạo yêu cầu.');
  const views = draftViews(stored, created);
  const draftOf = (key: string): StoredDraft => stored.find((item) => item.key === key)!;
  if (body.all === true) {
    const ready = views.filter((view) => view.ready);
    if (ready.length === 0) throw invalid('Chưa có bản nháp nào sẵn sàng để tạo yêu cầu. Hãy trả lời thêm câu hỏi của trợ lý.');
    return ready.map((view) => draftOf(view.key));
  }
  const key = typeof body.draft_key === 'string' ? body.draft_key.trim() : '';
  if (key) {
    const view = views.find((item) => item.key === key);
    if (!view) throw invalid('Không tìm thấy bản nháp này trong cuộc trò chuyện.', { draft_key: 'Không có bản nháp này.' });
    if (view.request) throw alreadyCreated(created.find((ref) => ref.key === key)!);
    return [draftOf(key)];
  }
  const open = views.filter((view) => !view.request);
  if (open.length === 0) throw alreadyCreated(created.at(-1)!);
  return [draftOf((open.find((view) => view.ready) ?? open[0]!).key)];
}

/** Why the claim did not apply, read after the fact (the claim itself is the atomic check). */
async function claimRefusal(ctx: Ctx, sessionId: number, key: string, hash: string, day: string, since: string): Promise<AppError> {
  const own = await ctx.env.DB.prepare('SELECT request_id FROM chat_session_requests WHERE session_id = ? AND draft_key = ?')
    .bind(sessionId, key).first<{ request_id: number | null }>();
  if (own?.request_id) {
    return new AppError(409, 'CHAT_DRAFT_CREATED', `Bản nháp này đã được tạo thành ${requestCode(own.request_id)}.`, { request_id: String(own.request_id) });
  }
  if (own) return new AppError(409, 'CHAT_BUSY', 'Yêu cầu đang được tạo từ bản nháp này. Tải lại trang để xem.');
  const twin = await ctx.env.DB.prepare(
    'SELECT request_id FROM chat_session_requests WHERE user_email = ? AND content_hash = ? AND created_at >= ? ORDER BY request_id IS NULL, id DESC LIMIT 1',
  ).bind(ctx.actor.id, hash, since).first<{ request_id: number | null }>();
  if (twin) {
    const where = twin.request_id ? ` (${requestCode(twin.request_id)})` : '';
    return new AppError(409, 'CHAT_DUPLICATE', `Bạn vừa tạo yêu cầu giống hệt${where} cách đây chưa tới 10 phút. Hãy mở yêu cầu đó và bổ sung bằng bình luận.`,
      twin.request_id ? { request_id: String(twin.request_id) } : undefined);
  }
  const made = await ctx.env.DB.prepare('SELECT COUNT(*) AS n FROM chat_session_requests WHERE user_email = ? AND created_at >= ?')
    .bind(ctx.actor.id, day).first<{ n: number }>();
  if (!unlimited(ctx) && (made?.n ?? 0) >= CHAT_CREATE_LIMITS.createsPerDay) {
    return new AppError(429, 'CHAT_CREATE_LIMIT', `Mỗi ngày chỉ tạo được ${CHAT_CREATE_LIMITS.createsPerDay} yêu cầu qua chat. Hãy thử lại vào ngày mai hoặc liên hệ chủ dự án.`);
  }
  return new AppError(409, 'CHAT_BUSY', 'Yêu cầu đang được tạo từ cuộc trò chuyện này. Tải lại trang để xem.');
}

async function createOne(ctx: Ctx, session: ChatSessionRow, item: StoredDraft): Promise<RequestDetail> {
  const input = { ...item.draft, severity: item.draft.severity ?? '', type: item.draft.type ?? '' };
  const { value, errors } = validateRequestInput(input);
  if (!value) throw invalid('Bản nháp còn thiếu thông tin. Hãy trả lời thêm câu hỏi của trợ lý.', errors);

  const db = ctx.env.DB;
  const hash = await contentHash(item.draft);
  const at = nowIso();
  const day = at.slice(0, 10);
  const since = new Date(Date.now() - CHAT_CREATE_LIMITS.duplicateWindowMs).toISOString();
  await db.prepare('DELETE FROM chat_session_requests WHERE session_id = ? AND draft_key = ? AND request_id IS NULL AND created_at < ?')
    .bind(session.id, item.key, new Date(Date.now() - CHAT_CREATE_LIMITS.staleClaimMs).toISOString()).run();
  // One statement claims the draft only while the daily create limit has room and no twin exists, so two clicks, two
  // tabs or two conversations confirmed at once cannot get past either check; UNIQUE (session_id, draft_key) makes the
  // second claim of the same draft a no-op.
  const claim = await db.prepare(
    `INSERT OR IGNORE INTO chat_session_requests (session_id, user_email, draft_key, request_id, content_hash, created_at)
     SELECT ?, ?, ?, NULL, ?, ?
      WHERE (? = 1 OR (SELECT COUNT(*) FROM chat_session_requests WHERE user_email = ? AND created_at >= ?) < ?)
        AND NOT EXISTS (SELECT 1 FROM chat_session_requests WHERE user_email = ? AND content_hash = ? AND created_at >= ?)`,
  ).bind(session.id, ctx.actor.id, item.key, hash, at, unlimited(ctx) ? 1 : 0, ctx.actor.id, day, CHAT_CREATE_LIMITS.createsPerDay, ctx.actor.id, hash, since).run();
  if ((claim.meta.changes ?? 0) === 0) throw await claimRefusal(ctx, session.id, item.key, hash, day, since);

  let request: RequestDetail;
  try {
    // The normal door with the person's own context: status 'submitted', waiting for the project owner.
    request = await createRequest(ctx, input);
  } catch (error) {
    await db.prepare('DELETE FROM chat_session_requests WHERE session_id = ? AND draft_key = ? AND request_id IS NULL').bind(session.id, item.key).run();
    throw error;
  }
  const done = nowIso();
  await db.batch([
    db.prepare('UPDATE chat_session_requests SET request_id = ? WHERE session_id = ? AND draft_key = ?').bind(request.id, session.id, item.key),
    // chat_sessions keeps describing the first request of the conversation (the source mark older readers use).
    db.prepare(
      `UPDATE chat_sessions SET request_id = COALESCE(request_id, ?), request_created_at = COALESCE(request_created_at, ?),
              content_hash = CASE WHEN content_hash = '' THEN ? ELSE content_hash END, pending = '', updated_at = ? WHERE id = ?`,
    ).bind(request.id, at, hash, done, session.id),
    eventStmt(ctx, request.id, 'created_via_chat', `Tạo qua chat AI · hội thoại #${session.id} (/chat/${session.id})`, done),
  ]);
  return request;
}

/** The Drive files the conversation kept follow the first request this call created; a failure is told, not thrown. */
async function attachKept(ctx: Ctx, sessionId: number, requestId: number): Promise<string | undefined> {
  try {
    const { skipped } = await attachDriveFiles(ctx, sessionId, requestId, false);
    return skipped.length ? `Chưa đính kèm được: ${skipped.join(' · ')}.` : undefined;
  } catch (error) {
    // The request exists; the person is told the Drive file did not follow and can attach it on the request page.
    console.error(JSON.stringify({ event: 'chat_drive_attach_failed', session_id: sessionId, request_id: requestId, error: String(error) }));
    return 'Chưa đính kèm được tệp Drive vào yêu cầu. Hãy đính kèm lại trên trang yêu cầu.';
  }
}

/**
 * Creates the confirmed draft(s). The content comes from the server's own copy of the conversation, never from the
 * browser. With `all`, a draft that cannot be created is reported in `failed` and the others still are; when none
 * could be created the first error is thrown.
 */
export async function createFromChat(ctx: Ctx, session: ChatSessionRow, body: Record<string, unknown>): Promise<ChatCreateResult> {
  const stored = readDrafts(session.draft);
  const targets = targetsOf(body, stored, await sessionRequests(ctx.env, session));
  const made: RequestDetail[] = [];
  const failed: Array<{ key: string; error: string }> = [];
  let firstError: unknown;
  for (const item of targets) {
    try {
      made.push(await createOne(ctx, session, item));
    } catch (error) {
      if (targets.length === 1) throw error;
      firstError ??= error;
      if (!(error instanceof AppError)) console.error(JSON.stringify({ event: 'chat_create_failed', session_id: session.id, draft_key: item.key, error: String(error) }));
      failed.push({ key: item.key, error: error instanceof AppError ? error.message : 'Chưa tạo được yêu cầu này. Hãy thử lại sau.' });
    }
  }
  if (made.length === 0) throw firstError;
  const driveError = await attachKept(ctx, session.id, made[0]!.id);
  const created = await sessionRequests(ctx.env, session);
  const mine = new Set(made.map((request) => request.id));
  return {
    request: made.at(-1)!, session_id: session.id,
    requests: created.filter((ref) => mine.has(ref.id)).map(publicRef), drafts: await withSimilar(ctx, draftViews(stored, created)),
    ...(failed.length ? { failed } : {}),
    ...(driveError ? { drive_error: driveError } : {}),
  };
}
