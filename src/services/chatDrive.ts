import { nowIso } from '../env';
import { eventStmt, type Ctx } from './context';
import { ALLOWED_EXTENSIONS, MAX_FILES_PER_REQUEST } from './files';
import { isTextName, isZip, readZip, type ZipEntry } from './zipRead';

/**
 * Google Drive files in the chat (RT-0580, ADR 0094): the person pastes a public Drive link, the server downloads the
 * file itself (never the model), reads a zip or a text file, and hands the text to the assistant only as untrusted data
 * blocks. The file is kept with the chat session and attached to the request when the person confirms. Only Drive
 * hosts are ever contacted: the download URL is built here from a strictly matched file id, and every redirect hop is
 * checked again. No Google credential exists for this; only links shared with "anyone with the link" open.
 */
export const DRIVE_LIMITS = {
  maxDownloadBytes: 10 * 1024 * 1024,
  timeoutMs: 20_000,
  maxRedirects: 3,
  /** Drive opens per person per day (each also counts as a chat turn). */
  perDay: 20,
  /** Files kept per conversation. */
  perSession: 5,
  maxTextChars: 60_000,
  maxCharsPerFile: 20_000,
} as const;

/** Appended by the server (not the model) to every reply that opened a file. */
export const DRIVE_PII_NOTE = 'Lưu ý: tệp này được lưu kèm yêu cầu, hãy che dữ liệu cá nhân của khách (họ tên, số điện thoại, CCCD, email…) trước khi chia sẻ.';

export type DriveFetch = (url: string, init: RequestInit) => Promise<Response>;
export const defaultDriveFetch: DriveFetch = (url, init) => fetch(url, init);

export type DriveRefusal =
  | 'not_https' | 'userinfo' | 'port' | 'host' | 'bad_link' | 'folder' | 'native_doc' | 'redirect_host' | 'too_many_redirects'
  | 'not_public' | 'not_found' | 'too_large' | 'timeout' | 'network' | 'empty' | 'unsupported_type' | 'daily_cap' | 'session_cap'
  | 'zip_corrupt' | 'zip64' | 'zip_too_many_entries' | 'zip_unsafe_path' | 'zip_too_large' | 'zip_bomb';

const REASONS: Record<DriveRefusal, string> = {
  not_https: 'Liên kết phải bắt đầu bằng https://.',
  userinfo: 'Liên kết có tên đăng nhập hoặc mật khẩu trong địa chỉ nên mình không mở.',
  port: 'Liên kết có cổng lạ trong địa chỉ nên mình không mở.',
  host: 'Mình chỉ mở liên kết Google Drive (drive.google.com hoặc docs.google.com).',
  bad_link: 'Mình không nhận ra mã tệp trong liên kết. Hãy dán liên kết dạng https://drive.google.com/file/d/…/view.',
  folder: 'Mình chưa mở được thư mục Drive. Hãy nén thư mục thành tệp .zip hoặc dán liên kết của từng tệp.',
  native_doc: 'Mình chưa đọc trực tiếp được Google Docs/Sheets/Slides. Hãy tải xuống dạng .txt, .csv hoặc .md, đưa lên Drive rồi dán liên kết tệp đó.',
  redirect_host: 'Liên kết chuyển hướng ra ngoài Google Drive nên mình không mở.',
  too_many_redirects: 'Liên kết chuyển hướng quá nhiều lần nên mình dừng lại.',
  not_public: 'Tệp chưa được chia sẻ công khai. Hãy đặt quyền "Bất kỳ ai có đường liên kết" rồi gửi lại.',
  not_found: 'Không tìm thấy tệp trên Drive (có thể đã bị xoá hoặc sai liên kết).',
  too_large: `Tệp lớn hơn ${DRIVE_LIMITS.maxDownloadBytes / 1024 / 1024} MB nên mình không tải.`,
  timeout: 'Drive trả lời quá chậm nên mình dừng tải. Bạn thử lại sau nhé.',
  network: 'Mình không tải được tệp từ Drive lúc này. Bạn thử lại sau nhé.',
  empty: 'Tệp trên Drive rỗng.',
  unsupported_type: 'Mình chỉ đọc được tệp .zip hoặc tệp văn bản (txt, md, csv, json, log, mã nguồn…).',
  daily_cap: `Hôm nay bạn đã mở ${DRIVE_LIMITS.perDay} tệp Drive qua chat, hãy đính kèm tệp bằng nút kẹp giấy hoặc thử lại vào ngày mai.`,
  session_cap: `Mỗi cuộc trò chuyện mở tối đa ${DRIVE_LIMITS.perSession} tệp Drive. Hãy bắt đầu cuộc mới hoặc đính kèm bằng nút kẹp giấy.`,
  zip_corrupt: 'Tệp .zip bị hỏng hoặc không đúng định dạng.',
  zip64: 'Tệp .zip dùng định dạng zip64 mà mình không đọc được.',
  zip_too_many_entries: 'Tệp .zip có hơn 50 tệp bên trong. Hãy chỉ nén những tệp cần thiết.',
  zip_unsafe_path: 'Tệp .zip có tên tệp bên trong không an toàn (đường dẫn tuyệt đối hoặc "..") nên mình không mở.',
  zip_too_large: 'Nội dung giải nén của tệp .zip vượt quá 20 MB.',
  zip_bomb: 'Tệp .zip có tỉ lệ nén bất thường (nghi "bom zip") nên mình không mở.',
};
const KEEP_GOING = ' Bạn vẫn có thể kể việc bằng lời hoặc đính kèm tệp bằng nút kẹp giấy.';

const LINK_HOSTS = new Set(['drive.google.com', 'docs.google.com']);
/** Where a download may be redirected; drive.usercontent.google.com only ever as a redirect target. */
const HOP_HOSTS = new Set(['drive.google.com', 'docs.google.com', 'drive.usercontent.google.com']);
const FILE_ID = /^[A-Za-z0-9_-]{10,200}$/;

/**
 * The first http(s) link of the text that names a Drive host (look-alikes included, so they are refused, not ignored).
 * A plain mention of a host without a scheme is ordinary text for the model and spends nothing of the Drive cap.
 */
export function findDriveLink(text: string): string | null {
  for (const raw of text.split(/\s+/)) {
    const token = raw.replace(/^[(<"'[]+|[)>"'\].,;:!?]+$/g, '');
    if (!/^https?:\/\//i.test(token)) continue;
    if (/(?:drive|docs)\.google\.|drive\.usercontent\.google/i.test(token)) return token;
  }
  return null;
}

export function parseDriveLink(raw: string): { ok: true; id: string } | { ok: false; reason: DriveRefusal } {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { ok: false, reason: /^https?:/i.test(raw) ? 'bad_link' : 'not_https' };
  }
  if (url.protocol !== 'https:') return { ok: false, reason: 'not_https' };
  if (url.username || url.password) return { ok: false, reason: 'userinfo' };
  if (url.port) return { ok: false, reason: 'port' };
  if (!LINK_HOSTS.has(url.hostname)) return { ok: false, reason: 'host' };
  const path = url.pathname;
  const fromQuery = (): { ok: true; id: string } | { ok: false; reason: DriveRefusal } => {
    const id = url.searchParams.get('id') ?? '';
    return FILE_ID.test(id) ? { ok: true, id } : { ok: false, reason: 'bad_link' };
  };
  if (url.hostname === 'docs.google.com') {
    if (/^\/(?:document|spreadsheets|presentation|forms|drawings)\/d\//.test(path)) return { ok: false, reason: 'native_doc' };
    return path === '/uc' ? fromQuery() : { ok: false, reason: 'bad_link' };
  }
  if (path.startsWith('/drive/folders/') || path.startsWith('/drive/u/')) return { ok: false, reason: 'folder' };
  const file = /^\/file\/d\/([A-Za-z0-9_-]{10,200})(?:\/(?:view|edit|preview))?\/?$/.exec(path);
  if (file) return { ok: true, id: file[1]! };
  if (path === '/open' || path === '/uc') return fromQuery();
  return { ok: false, reason: 'bad_link' };
}

/** Checks one redirect target; the sign-in page means the file is not public. */
function hop(next: URL): DriveRefusal | null {
  if (next.protocol !== 'https:' || next.username || next.password || next.port) return 'redirect_host';
  if (next.hostname === 'accounts.google.com') return 'not_public';
  return HOP_HOSTS.has(next.hostname) ? null : 'redirect_host';
}

function filenameOf(disposition: string, id: string): string {
  const star = /filename\*\s*=\s*UTF-8''([^;]+)/i.exec(disposition);
  let name = '';
  if (star) {
    // A malformed encoded name is not an error worth stopping for: the plain filename (or a made-up one) is used instead.
    try { name = decodeURIComponent(star[1]!.trim()); } catch { name = ''; }
  }
  if (!name) name = /filename\s*=\s*"([^"]*)"/i.exec(disposition)?.[1] ?? /filename\s*=\s*([^;]+)/i.exec(disposition)?.[1]?.trim() ?? '';
  const base = (name.split(/[\\/]/).pop() ?? '').replace(/[\u0000-\u001f"<>|:*?]/g, '_').slice(0, 150);
  return base || `drive-${id.slice(0, 8)}`;
}

type Download = { ok: true; bytes: Uint8Array; name: string } | { ok: false; reason: DriveRefusal };

/** Reads the body, stopping (and cancelling the stream) as soon as it passes the size limit. */
async function readCapped(response: Response): Promise<Uint8Array | null> {
  const reader = response.body?.getReader();
  if (!reader) return new Uint8Array();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > DRIVE_LIMITS.maxDownloadBytes) { await reader.cancel(); return null; }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const chunk of chunks) { out.set(chunk, at); at += chunk.byteLength; }
  return out;
}

/** Downloads by id from the URL built here, following at most `maxRedirects` hops by hand, each re-checked. */
async function download(fetcher: DriveFetch, id: string): Promise<Download> {
  let url = new URL(`https://drive.google.com/uc?export=download&id=${encodeURIComponent(id)}`);
  const signal = AbortSignal.timeout(DRIVE_LIMITS.timeoutMs);
  try {
    for (let hops = 0; ; hops += 1) {
      const response = await fetcher(url.href, { method: 'GET', redirect: 'manual', signal, headers: { Accept: '*/*' } });
      if (response.status >= 300 && response.status < 400) {
        await response.body?.cancel();
        if (hops >= DRIVE_LIMITS.maxRedirects) return { ok: false, reason: 'too_many_redirects' };
        const location = response.headers.get('Location');
        if (!location) return { ok: false, reason: 'network' };
        const next = new URL(location, url);
        const refused = hop(next);
        if (refused) return { ok: false, reason: refused };
        url = next;
        continue;
      }
      if (!response.ok) {
        await response.body?.cancel();
        return { ok: false, reason: response.status === 404 ? 'not_found' : response.status === 401 || response.status === 403 ? 'not_public' : 'network' };
      }
      const disposition = response.headers.get('Content-Disposition') ?? '';
      // Drive answers a private file (or its own warning page) with HTML and no attachment header.
      if (!disposition && (response.headers.get('Content-Type') ?? '').includes('text/html')) {
        await response.body?.cancel();
        return { ok: false, reason: 'not_public' };
      }
      if (Number(response.headers.get('Content-Length') ?? 0) > DRIVE_LIMITS.maxDownloadBytes) {
        await response.body?.cancel();
        return { ok: false, reason: 'too_large' };
      }
      const bytes = await readCapped(response);
      if (!bytes) return { ok: false, reason: 'too_large' };
      if (bytes.byteLength === 0) return { ok: false, reason: 'empty' };
      return { ok: true, bytes, name: filenameOf(disposition, id) };
    }
  } catch (error) {
    const name = (error as { name?: string }).name;
    console.warn(JSON.stringify({ event: 'chat_drive_fetch_failed', error: name ?? 'Error' }));
    return { ok: false, reason: name === 'TimeoutError' || name === 'AbortError' ? 'timeout' : 'network' };
  }
}

export interface ChatDriveFile { path: string; size: number; read: boolean; reason?: string }
export interface ChatDriveView {
  name: string; size: number; files: ChatDriveFile[]; skipped_reason?: DriveRefusal; attachment_id: string | null;
}
export type DriveTurn =
  | { ok: false; reply: string; view: ChatDriveView }
  | { ok: true; blocks: string; view: ChatDriveView };

/** A name from the archive or the download, safe to show inside a data block: no control characters, quotes or tags, ≤ 150 chars. */
export const safeLabel = (name: string): string => name.replace(/[\u0000-\u001f\u007f]/g, '').replace(/["<>&]/g, '_').slice(0, 150);

const NEUTRAL = /<\/?\s*(?:file_content|user_message)\b[^>]*>/gi;
/** One file as data: a tag inside the text cannot close the block or open a user message. */
export function fileBlock(name: string, text: string): string {
  const safe = safeLabel(name);
  return `<file_content name="${safe}">\n${text.replace(NEUTRAL, '[thẻ bị loại]')}\n</file_content>`;
}

/** The data blocks for the model: each file clipped, the whole kept under `maxTextChars`. */
function blocksOf(name: string, entries: ZipEntry[]): string {
  let room = DRIVE_LIMITS.maxTextChars;
  const parts: string[] = [];
  for (const entry of entries) {
    if (!entry.read || entry.text === undefined || room <= 0) continue;
    const limit = Math.min(DRIVE_LIMITS.maxCharsPerFile, room);
    const clipped = entry.text.length > limit || entry.truncated;
    const text = entry.text.slice(0, limit) + (clipped ? '\n[…đã cắt bớt]' : '');
    room -= Math.min(entry.text.length, limit);
    parts.push(fileBlock(entry.path, text));
  }
  // The file's own name and the names of what was not read come from the file too, so they sit in a data block as well.
  const unread = entries.filter((e) => !e.read).map((e) => safeLabel(e.path));
  const index = [`Tệp gửi qua Google Drive: ${safeLabel(name)}`, ...(unread.length ? [`Tệp không đọc (chỉ có tên): ${unread.join(', ')}`] : [])];
  return [fileBlock('(danh sách tệp)', index.join('\n')), ...parts].join('\n');
}

const dayStart = (): string => nowIso().slice(0, 10);
const manifestKey = (sessionId: number) => `chat/${sessionId}/drive.json`;
interface Kept { id: string; key: string; filename: string; content_type: string; size: number }

async function kept(ctx: Ctx, sessionId: number): Promise<Kept[]> {
  const object = await ctx.env.FILES.get(manifestKey(sessionId));
  if (!object) return [];
  try {
    return JSON.parse(new TextDecoder().decode(await object.arrayBuffer())) as Kept[];
  } catch (error) {
    console.error(JSON.stringify({ event: 'chat_drive_manifest_unreadable', session_id: sessionId, error: String(error) }));
    throw error;
  }
}

async function hashId(id: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(id)));
  return [...digest].slice(0, 8).map((b) => b.toString(16).padStart(2, '0')).join('');
}

const contentTypeOf = (name: string, zip: boolean): string => {
  if (zip) return 'application/zip';
  const ext = name.split('.').pop()?.toLowerCase() ?? '';
  if (ext === 'csv') return 'text/csv; charset=utf-8';
  if (ext === 'json') return 'application/json';
  return 'text/plain; charset=utf-8';
};

/**
 * Handles a turn whose text holds a Drive link: null when it holds none. A refusal comes with a fixed Vietnamese reply
 * (no model call is needed for it); a success brings the data blocks for the model and the kept file's view.
 */
export async function driveTurn(ctx: Ctx, sessionId: number, text: string, fetcher: DriveFetch): Promise<DriveTurn | null> {
  const link = findDriveLink(text);
  if (link === null) return null;
  const log = (outcome: string, extra: Record<string, unknown> = {}) => console.info(JSON.stringify({
    event: 'chat_drive_open', actor: ctx.actor.id, session_id: sessionId, file_id_hash: null, size: 0, entries: 0, outcome, ...extra,
  }));
  const record = (outcome: string) => ctx.env.DB.prepare(
    'INSERT INTO chat_turns (session_id, user_email, outcome, model, cost_usd, created_at) VALUES (?, ?, ?, ?, 0, ?)',
  ).bind(sessionId, ctx.actor.id, `drive_${outcome}`, '', nowIso()).run();
  const refuse = async (reason: DriveRefusal, extra: Record<string, unknown> = {}): Promise<DriveTurn> => {
    log(reason, extra);
    await record('refused');
    return { ok: false, reply: REASONS[reason] + KEEP_GOING, view: { name: '', size: 0, files: [], skipped_reason: reason, attachment_id: null } };
  };

  const opens = await ctx.env.DB.prepare(
    "SELECT COUNT(*) AS n FROM chat_turns WHERE user_email = ? AND created_at >= ? AND substr(outcome, 1, 6) = 'drive_'",
  ).bind(ctx.actor.id, dayStart()).first<{ n: number }>();
  if ((opens?.n ?? 0) >= DRIVE_LIMITS.perDay) return refuse('daily_cap');
  const parsed = parseDriveLink(link);
  if (!parsed.ok) return refuse(parsed.reason);
  const idHash = await hashId(parsed.id);
  const list = await kept(ctx, sessionId);
  if (list.length >= DRIVE_LIMITS.perSession) return refuse('session_cap', { file_id_hash: idHash });

  const got = await download(fetcher, parsed.id);
  if (!got.ok) return refuse(got.reason, { file_id_hash: idHash });
  const zip = isZip(got.bytes) || got.name.toLowerCase().endsWith('.zip');
  let entries: ZipEntry[];
  if (zip) {
    const read = await readZip(got.bytes);
    if (!read.ok) return refuse(read.code, { file_id_hash: idHash, size: got.bytes.byteLength });
    entries = read.entries;
  } else if (isTextName(got.name)) {
    entries = [{ path: got.name, size: got.bytes.byteLength, read: true, text: new TextDecoder('utf-8').decode(got.bytes) }];
  } else {
    return refuse('unsupported_type', { file_id_hash: idHash, size: got.bytes.byteLength });
  }

  const name = zip && !got.name.toLowerCase().endsWith('.zip') ? `${got.name}.zip` : got.name;
  const ext = name.includes('.') ? name.split('.').pop()!.toLowerCase() : 'txt';
  const files = entries.map((e): ChatDriveFile => ({ path: e.path, size: e.size, read: e.read, ...(e.reason ? { reason: e.reason } : {}) }));
  // Read but not kept: a type the attachment store refuses (uploadAttachment's rule) cannot be attached later either.
  if (!ALLOWED_EXTENSIONS.includes(ext)) {
    log('ok_not_kept', { file_id_hash: idHash, size: got.bytes.byteLength, entries: entries.length });
    await record('ok');
    return { ok: true, blocks: blocksOf(name, entries), view: { name, size: got.bytes.byteLength, files, attachment_id: null } };
  }
  const id = crypto.randomUUID();
  const item: Kept = { id, key: `chat/${sessionId}/${id}.${ext}`, filename: name, content_type: contentTypeOf(name, zip), size: got.bytes.byteLength };
  await ctx.env.FILES.put(item.key, got.bytes.buffer.slice(got.bytes.byteOffset, got.bytes.byteOffset + got.bytes.byteLength) as ArrayBuffer,
    { httpMetadata: { contentType: item.content_type } });
  await ctx.env.FILES.put(manifestKey(sessionId), new TextEncoder().encode(JSON.stringify([...list, item])).buffer as ArrayBuffer,
    { httpMetadata: { contentType: 'application/json' } });
  log('ok', { file_id_hash: idHash, size: item.size, entries: entries.length });
  await record('ok');
  return { ok: true, blocks: blocksOf(name, entries), view: { name, size: item.size, files, attachment_id: id } };
}

export interface DriveAttach { ids: string[]; skipped: string[] }

/**
 * Attaches the files the conversation kept to a request: part of the request itself (`draft` false, a `file_added`
 * event each) or as drafts a comment about to be posted takes over. The attachment store's rules apply as for an
 * upload (allowed extensions, at most MAX_FILES_PER_REQUEST per request); what does not fit is named in `skipped`.
 * The kept list is emptied, so nothing attaches twice.
 */
export async function attachDriveFiles(ctx: Ctx, sessionId: number, requestId: number, draft: boolean): Promise<DriveAttach> {
  const list = await kept(ctx, sessionId);
  if (list.length === 0) return { ids: [], skipped: [] };
  const count = await ctx.env.DB.prepare('SELECT COUNT(*) AS n FROM attachments WHERE request_id = ?').bind(requestId).first<{ n: number }>();
  let room = MAX_FILES_PER_REQUEST - (count?.n ?? 0);
  const take: Kept[] = [];
  const skipped: string[] = [];
  for (const item of list) {
    const ext = item.filename.includes('.') ? item.filename.split('.').pop()!.toLowerCase() : '';
    if (!ALLOWED_EXTENSIONS.includes(ext)) { skipped.push(`${item.filename}: loại tệp không được hỗ trợ`); continue; }
    if (room <= 0) { skipped.push(`${item.filename}: yêu cầu đã đủ ${MAX_FILES_PER_REQUEST} tệp`); continue; }
    room -= 1;
    take.push(item);
  }
  const at = nowIso();
  const stmts = take.flatMap((item) => [
    ctx.env.DB.prepare(
      `INSERT INTO attachments (id, request_id, comment_id, draft, filename, content_type, size, r2_key, uploaded_by, created_at)
       VALUES (?, ?, NULL, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(item.id, requestId, draft ? 1 : 0, item.filename, item.content_type, item.size, item.key, ctx.actor.id, at),
    ...(draft ? [] : [eventStmt(ctx, requestId, 'file_added', item.filename, at)]),
  ]);
  if (stmts.length) await ctx.env.DB.batch(stmts);
  await ctx.env.FILES.delete(manifestKey(sessionId));
  // A file that could not be attached is no one's attachment: it does not stay in storage.
  for (const item of list) if (!take.includes(item)) await ctx.env.FILES.delete(item.key);
  if (skipped.length) console.warn(JSON.stringify({ event: 'chat_drive_attach_skipped', session_id: sessionId, request_id: requestId, count: skipped.length }));
  return { ids: take.map((item) => item.id), skipped };
}

/** Kept files of conversations this old that were never attached are deleted by the daily sweep. */
export const DRIVE_KEEP_DAYS = 7;
const SWEEP_MARK = 'sweep_drive';

/**
 * Deletes the kept Drive files of conversations whose last open is older than DRIVE_KEEP_DAYS (RT-0580): files a
 * confirmed request or comment took over are attachments and stay; the rest and the session's list go. Each swept
 * conversation gets a `sweep_drive` row so it is not looked at again until it opens another file. Runs from the scheduled jobs (ops.ts).
 */
export async function sweepDriveKeeps(env: Ctx['env'], now = Date.now(), limit = 50): Promise<number> {
  const before = new Date(now - DRIVE_KEEP_DAYS * 86_400_000).toISOString();
  const sessions = (await env.DB.prepare(
    // A conversation that opened a file after its last sweep is swept again (RT-0580 review).
    `SELECT d.session_id FROM (SELECT session_id, MAX(created_at) AS last_open FROM chat_turns WHERE outcome = 'drive_ok' GROUP BY session_id) d
      WHERE d.last_open < ?
        AND NOT EXISTS (SELECT 1 FROM chat_turns s WHERE s.session_id = d.session_id AND s.outcome = ? AND s.created_at >= d.last_open)
      LIMIT ?`,
  ).bind(before, SWEEP_MARK, limit).all<{ session_id: number }>()).results;
  let removed = 0;
  for (const { session_id: sessionId } of sessions) {
    const object = await env.FILES.get(manifestKey(sessionId));
    const list = object ? JSON.parse(new TextDecoder().decode(await object.arrayBuffer())) as Kept[] : [];
    for (const item of list) {
      const attached = await env.DB.prepare('SELECT 1 AS n FROM attachments WHERE id = ?').bind(item.id).first();
      if (!attached) { await env.FILES.delete(item.key); removed += 1; }
    }
    await env.FILES.delete(manifestKey(sessionId));
    await env.DB.prepare("INSERT INTO chat_turns (session_id, user_email, outcome, model, cost_usd, created_at) VALUES (?, 'system:sweep', ?, '', 0, ?)")
      .bind(sessionId, SWEEP_MARK, new Date(now).toISOString()).run();
  }
  if (sessions.length) console.info(JSON.stringify({ event: 'chat_drive_sweep', sessions: sessions.length, removed }));
  return removed;
}

/** Undoes draft rows a failed comment left behind (the kept files stay in storage, listed again for the next try). */
export async function detachDriveDrafts(ctx: Ctx, sessionId: number, ids: string[]): Promise<void> {
  if (ids.length === 0) return;
  const rows = (await ctx.env.DB.prepare(`SELECT id, filename, content_type, size, r2_key FROM attachments WHERE draft = 1 AND id IN (${ids.map(() => '?').join(',')})`)
    .bind(...ids).all<{ id: string; filename: string; content_type: string; size: number; r2_key: string }>()).results;
  await ctx.env.DB.prepare(`DELETE FROM attachments WHERE draft = 1 AND id IN (${ids.map(() => '?').join(',')})`).bind(...ids).run();
  const list: Kept[] = rows.map((r) => ({ id: r.id, key: r.r2_key, filename: r.filename, content_type: r.content_type, size: r.size }));
  await ctx.env.FILES.put(manifestKey(sessionId), new TextEncoder().encode(JSON.stringify(list)).buffer as ArrayBuffer,
    { httpMetadata: { contentType: 'application/json' } });
}
