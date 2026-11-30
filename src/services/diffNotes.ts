import { AppError, forbidden, invalid, notFound, nowIso, type Env } from '../env';
import type { RequestDetail } from '../shared';
import type { Ctx } from './context';
import { redact } from './evidence';
import { loadRow } from './requests';
import { getSetting } from './settings';
import { act } from './workflow';

/**
 * Line notes on a delivered diff (RT-1535, Orca F1). The owner or the partner notes changed lines of the current
 * delivery; "send" turns the open notes into one rework brief (grouped by file) that reopens the request, so the usual
 * watcher flow picks it up. When the next delivery's diff arrives, a note whose line it rewrote resolves and a note whose
 * line it removed outright is kept as outdated, never lost.
 *
 * Behind the setting `orca_f1_enabled`: an ISO instant, on until then; no row, a past instant or any other value is off,
 * so the feature switches itself off at its expiry and one delete turns it off at once.
 */
export const DIFF_NOTES_KEY = 'orca_f1_enabled';

/** A stored diff larger than this is refused (one D1 row; the diff of a reviewable delivery is far smaller). */
export const MAX_DIFF_CHARS = 200_000;
export const MAX_NOTE_CHARS = 2000;
/** Room for the brief inside the 5000-character comment limit of a reopen. */
const MAX_BRIEF_CHARS = 4800;

export type DiffLineKind = 'hunk' | 'ctx' | 'add' | 'del';
export interface DiffLine { kind: DiffLineKind; old: number | null; new: number | null; text: string }
export interface DiffFile { path: string; lines: DiffLine[] }
export type NoteSide = 'old' | 'new';
export type NoteState = 'open' | 'sent' | 'outdated' | 'resolved';
export type NoteFate = 'open' | 'outdated' | 'resolved';

export interface DiffNote {
  id: number; request_id: number; delivery_id: number; file: string; line: number; side: NoteSide; body: string;
  author: string; created_at: string; sent_at: string | null; outdated_at: string | null; resolved_at: string | null;
  state: NoteState;
}

export interface DiffNotesView {
  enabled: boolean;
  /** The current delivery (events.id of its action:deliver), null before the first one. */
  delivery_id: number | null;
  files: DiffFile[];
  notes: DiffNote[];
  can_note: boolean;
  can_send: boolean;
}

export interface NoteInput { requestId: number; deliveryId: number; file: unknown; line: unknown; side: unknown; body: unknown }

type NoteRow = Omit<DiffNote, 'state'>;

export function diffNotesActive(value: string, now: number): boolean {
  const until = Date.parse(value);
  return Number.isFinite(until) && until > now;
}

async function isOn(env: Env): Promise<boolean> {
  return diffNotesActive(await getSetting(env, DIFF_NOTES_KEY), Date.now());
}

async function assertOn(env: Env): Promise<void> {
  if (!(await isOn(env))) throw new AppError(404, 'FEATURE_OFF', 'Ghi chú theo dòng chưa bật.');
}

const reviewer = (ctx: Ctx): boolean => ctx.actor.kind === 'owner' || ctx.actor.kind === 'partner';

const HUNK = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;
const pathOf = (raw: string): string => raw.replace(/\t.*$/, '').trim().replace(/^[ab]\//, '');

/** Reads a unified diff (git diff output) into files with old and new line numbers; lines outside hunks are skipped. */
export function parseUnifiedDiff(text: string): DiffFile[] {
  const files: DiffFile[] = [];
  let file: DiffFile | null = null;
  let from = '';
  let oldNo = 0;
  let newNo = 0;
  let oldLeft = 0;
  let newLeft = 0;
  for (const line of text.replace(/\r\n/g, '\n').split('\n')) {
    if (file && (oldLeft > 0 || newLeft > 0)) {
      if (line.startsWith('\\')) continue; // "\ No newline at end of file"
      const mark = line[0] ?? ' ';
      const body = line.slice(1);
      if (mark === '+') { file.lines.push({ kind: 'add', old: null, new: newNo++, text: body }); newLeft--; continue; }
      if (mark === '-') { file.lines.push({ kind: 'del', old: oldNo++, new: null, text: body }); oldLeft--; continue; }
      if (mark === ' ' || line === '') {
        file.lines.push({ kind: 'ctx', old: oldNo++, new: newNo++, text: body });
        oldLeft--; newLeft--;
        continue;
      }
      oldLeft = 0; newLeft = 0; // a malformed hunk ends here; the line is read as a header below
    }
    if (line.startsWith('--- ')) { from = pathOf(line.slice(4)); continue; }
    if (line.startsWith('+++ ')) {
      const to = pathOf(line.slice(4));
      file = { path: to === '/dev/null' ? from : to, lines: [] };
      files.push(file);
      continue;
    }
    const hunk = file ? HUNK.exec(line) : null;
    if (file && hunk) {
      oldNo = Number(hunk[1]); newNo = Number(hunk[3]);
      oldLeft = hunk[2] === undefined ? 1 : Number(hunk[2]);
      newLeft = hunk[4] === undefined ? 1 : Number(hunk[4]);
      file.lines.push({ kind: 'hunk', old: null, new: null, text: line });
    }
  }
  return files;
}

/**
 * What the next delivery's diff did to a note's line. The note's "new" line numbers are the old side of that diff:
 * removed with nothing written in its place is outdated, removed inside a block that also adds lines is a rewrite
 * (resolved), anything else leaves the note open. A note on a removed line ("old" side) cannot be followed: open.
 */
export function noteFate(note: { file: string; line: number; side: NoteSide }, later: DiffFile[]): NoteFate {
  if (note.side !== 'new') return 'open';
  const file = later.find((f) => f.path === note.file);
  if (!file) return 'open';
  let block: DiffLine[] = [];
  const settle = (): NoteFate | null => {
    if (!block.some((l) => l.kind === 'del' && l.old === note.line)) return null;
    return block.some((l) => l.kind === 'add') ? 'resolved' : 'outdated';
  };
  for (const line of file.lines) {
    if (line.kind === 'add' || line.kind === 'del') { block.push(line); continue; }
    const fate = settle();
    if (fate) return fate;
    block = [];
  }
  return settle() ?? 'open';
}

const stateOf = (row: NoteRow): NoteState =>
  row.resolved_at ? 'resolved' : row.outdated_at ? 'outdated' : row.sent_at ? 'sent' : 'open';

const NOTE_COLUMNS = 'id, request_id, delivery_id, file, line, side, body, author, created_at, sent_at, outdated_at, resolved_at';

async function latestDelivery(env: Env, requestId: number): Promise<number | null> {
  const id = await env.DB.prepare("SELECT MAX(id) AS id FROM events WHERE request_id = ? AND kind = 'action:deliver'")
    .bind(requestId).first<number | null>('id');
  return id ?? null;
}

async function storedDiff(env: Env, requestId: number, deliveryId: number): Promise<DiffFile[]> {
  const diff = await env.DB.prepare('SELECT diff FROM delivery_diffs WHERE request_id = ? AND delivery_id = ?')
    .bind(requestId, deliveryId).first<string>('diff');
  return diff ? parseUnifiedDiff(diff) : [];
}

/** `where` is a fixed SQL tail of this file; every value in it is a bound parameter. */
async function notesOf(env: Env, requestId: number, where = '', binds: unknown[] = []): Promise<NoteRow[]> {
  const rows = await env.DB.prepare(
    `SELECT ${NOTE_COLUMNS} FROM diff_notes WHERE request_id = ?${where} ORDER BY file, line, id`,
  ).bind(requestId, ...binds).all<NoteRow>();
  return rows.results;
}

const OPEN = ' AND sent_at IS NULL AND resolved_at IS NULL';

/** The notes of a request with the diff of its current delivery; `enabled: false` and nothing else while the flag is off. */
export async function listDiffNotes(ctx: Ctx, requestId: number): Promise<DiffNotesView> {
  const row = await loadRow(ctx, requestId);
  if (!(await isOn(ctx.env))) return { enabled: false, delivery_id: null, files: [], notes: [], can_note: false, can_send: false };
  const deliveryId = await latestDelivery(ctx.env, requestId);
  const files = deliveryId === null ? [] : await storedDiff(ctx.env, requestId, deliveryId);
  const notes = (await notesOf(ctx.env, requestId)).map((n) => ({ ...n, state: stateOf(n) }));
  const open = row.status === 'delivered' && reviewer(ctx);
  return {
    enabled: true, delivery_id: deliveryId, files, notes,
    can_note: open && files.length > 0,
    can_send: open && notes.some((n) => n.state === 'open' || n.state === 'outdated'),
  };
}

/**
 * Stores the unified diff of the current delivery (staff: the delivering agent or the owner), masked like evidence
 * files, and settles the open notes of the delivery before it against it: rewritten lines resolve, removed ones go
 * outdated. Attaching again replaces the diff of the same delivery.
 */
export async function attachDiff(ctx: Ctx, requestId: number, diff: unknown): Promise<DiffNotesView> {
  await assertOn(ctx.env);
  if (ctx.actor.kind !== 'owner' && ctx.actor.kind !== 'agent') throw forbidden();
  await loadRow(ctx, requestId);
  const deliveryId = await latestDelivery(ctx.env, requestId);
  if (deliveryId === null) throw invalid('Yêu cầu chưa có lần bàn giao nào.');
  if (typeof diff !== 'string' || diff.trim() === '') throw invalid('Cần nội dung diff.', { diff: 'Dán kết quả git diff.' });
  if (diff.length > MAX_DIFF_CHARS) throw invalid(`Diff tối đa ${MAX_DIFF_CHARS} ký tự.`, { diff: 'Diff quá dài.' });
  const masked = redact(diff);
  const files = parseUnifiedDiff(masked);
  if (files.length === 0) throw invalid('Không đọc được diff (cần định dạng unified diff).', { diff: 'Không có tệp nào.' });

  const at = nowIso();
  const db = ctx.env.DB;
  const stmts: D1PreparedStatement[] = [
    db.prepare(
      `INSERT INTO delivery_diffs (request_id, delivery_id, diff, created_at) VALUES (?, ?, ?, ?)
       ON CONFLICT (request_id, delivery_id) DO UPDATE SET diff = excluded.diff, created_at = excluded.created_at`,
    ).bind(requestId, deliveryId, masked, at),
  ];
  const earlier = await notesOf(ctx.env, requestId, ' AND delivery_id < ? AND resolved_at IS NULL AND outdated_at IS NULL', [deliveryId]);
  const previous = Math.max(0, ...earlier.map((n) => n.delivery_id));
  for (const note of earlier.filter((n) => n.delivery_id === previous)) {
    const fate = noteFate(note, files);
    if (fate === 'open') continue;
    const column = fate === 'resolved' ? 'resolved_at' : 'outdated_at';
    stmts.push(db.prepare(`UPDATE diff_notes SET ${column} = ? WHERE id = ? AND ${column} IS NULL`).bind(at, note.id));
  }
  await db.batch(stmts);
  return listDiffNotes(ctx, requestId);
}

/** A note of the owner or the partner on one line of the current delivery's diff. */
export async function addNote(ctx: Ctx, input: NoteInput): Promise<DiffNote> {
  await assertOn(ctx.env);
  if (!reviewer(ctx)) throw forbidden();
  const row = await loadRow(ctx, input.requestId);
  if (row.status !== 'delivered') throw invalid('Chỉ ghi chú được trên bản đang chờ nghiệm thu.');
  const current = await latestDelivery(ctx.env, input.requestId);
  if (current === null || input.deliveryId !== current) {
    throw invalid('Bản bàn giao này đã cũ; tải lại để ghi chú trên bản mới nhất.');
  }
  const side = input.side === 'old' || input.side === 'new' ? input.side : null;
  if (!side) throw invalid('side phải là "old" hoặc "new".', { side: 'old | new' });
  const line = Number(input.line);
  const file = typeof input.file === 'string' ? input.file : '';
  const body = typeof input.body === 'string' ? input.body.trim() : '';
  if (body.length === 0 || body.length > MAX_NOTE_CHARS) {
    throw invalid(`Ghi chú cần 1-${MAX_NOTE_CHARS} ký tự.`, { body: `1-${MAX_NOTE_CHARS} ký tự.` });
  }
  const files = await storedDiff(ctx.env, input.requestId, current);
  const target = files.find((f) => f.path === file);
  const onDiff = Number.isInteger(line) && target?.lines.some((l) => l.kind !== 'hunk' && (side === 'new' ? l.new : l.old) === line);
  if (!onDiff) throw invalid('Dòng này không có trong diff của bản bàn giao.', { line: 'Chọn một dòng của diff.' });

  const note = await ctx.env.DB.prepare(
    `INSERT INTO diff_notes (request_id, delivery_id, file, line, side, body, author, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING ${NOTE_COLUMNS}`,
  ).bind(input.requestId, current, file, line, side, body, ctx.actor.name, nowIso()).first<NoteRow>();
  if (!note) throw new AppError(500, 'NOT_SAVED', 'Không lưu được ghi chú.');
  return { ...note, state: stateOf(note) };
}

/** A person marks a note done; it no longer goes into a brief. */
export async function resolveNote(ctx: Ctx, requestId: number, noteId: number): Promise<DiffNotesView> {
  await assertOn(ctx.env);
  if (!reviewer(ctx)) throw forbidden();
  await loadRow(ctx, requestId);
  const found = await ctx.env.DB.prepare('SELECT id FROM diff_notes WHERE id = ? AND request_id = ?').bind(noteId, requestId).first<number>('id');
  if (!found) throw notFound('Không có ghi chú này.');
  await ctx.env.DB.prepare('UPDATE diff_notes SET resolved_at = ? WHERE id = ? AND resolved_at IS NULL').bind(nowIso(), noteId).run();
  return listDiffNotes(ctx, requestId);
}

const oneLine = (text: string): string => text.replace(/\s*\n\s*/g, ' / ');

/** The brief of the given notes (file order, then line), cut to what fits one comment; `ids` are the notes it holds. */
function briefOf(notes: NoteRow[]): { text: string; ids: number[] } {
  const parts: string[] = [];
  const ids: number[] = [];
  let file = '';
  let size = 0;
  for (const note of notes) {
    const head = note.file === file ? '' : `\n### ${note.file}\n`;
    const where = note.side === 'new' ? 'bản mới' : 'bản cũ';
    const gone = note.outdated_at ? ' (dòng đã bị xoá ở lần bàn giao sau)' : '';
    const item = `${head}- Dòng ${note.line} (${where})${gone}: ${oneLine(note.body)}\n`;
    if (size + item.length > MAX_BRIEF_CHARS - 200) break;
    parts.push(item); ids.push(note.id); size += item.length; file = note.file;
  }
  if (ids.length === 0) return { text: '', ids };
  const rest = notes.length - ids.length;
  const tail = rest > 0 ? `\n(Còn ${rest} ghi chú, gửi ở lần sau.)` : '';
  return { text: `Ghi chú theo dòng trên bản bàn giao (${ids.length} ghi chú). Sửa từng điểm rồi bàn giao lại:\n${parts.join('')}${tail}`.trim(), ids };
}

/** The rework brief of the open (unsent, unresolved) notes of a request, grouped by file; '' when there is none. */
export async function composeReworkBrief(env: Env, requestId: number): Promise<string> {
  return briefOf(await notesOf(env, requestId, OPEN)).text;
}

/**
 * Sends the open notes back as one rework brief: the notes are claimed first (a second click finds none), then the
 * request is reopened with the brief as the comment through the normal workflow (status, comment, event and notice in
 * one batch there). If the reopen is refused the claim is undone, so no note is marked sent without its brief.
 */
export async function sendNotes(ctx: Ctx, requestId: number): Promise<RequestDetail> {
  await assertOn(ctx.env);
  await loadRow(ctx, requestId);
  const { text, ids } = briefOf(await notesOf(ctx.env, requestId, OPEN));
  if (ids.length === 0) throw invalid('Không có ghi chú nào để gửi.');
  const at = nowIso();
  const db = ctx.env.DB;
  const claimed = await db.prepare(
    `UPDATE diff_notes SET sent_at = ? WHERE request_id = ?${OPEN} AND id IN (${ids.map(() => '?').join(', ')})`,
  ).bind(at, requestId, ...ids).run();
  const release = () => db.prepare('UPDATE diff_notes SET sent_at = NULL WHERE request_id = ? AND sent_at = ?').bind(requestId, at).run();
  if ((claimed.meta.changes ?? 0) !== ids.length) {
    await release();
    throw new AppError(409, 'CONFLICT', 'Ghi chú vừa được gửi ở nơi khác. Tải lại rồi thử lại.');
  }
  try {
    return await act(ctx, requestId, 'reopen', { note: text });
  } catch (error) {
    try {
      await release();
    } catch (undo) {
      console.error(JSON.stringify({ event: 'diff_notes_release_failed', request_id: requestId, error: String(undo) }));
    }
    throw error;
  }
}
