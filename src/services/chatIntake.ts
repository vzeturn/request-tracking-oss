import { anthropicChat, scriptedChat, type ChatAssistant, type ChatModelTurn, type ChatTurnExtra } from '../ai/chat';
import { offlineTurn } from '../ai/chatOffline';
import type { IntakeDraftData, IntakeMessage } from '../ai/intake';
import type { UsageRecord } from '../ai/usage';
import { AppError, forbidden, invalid, notFound, nowIso, type Env } from '../env';
import { requestCode, type RequestDetail } from '../shared';
import { listProjects } from './admin';
import { dailyBudget, recordUsage } from './aiusage';
import type { Ctx } from './context';
import { loadRow } from './requests';
import { addComment } from './workflow';
import {
  CAPABILITY_LIMITS, PARTNER_CAPABILITY_REPLY, capabilityTurn, confirmCapability, type CapabilityPending, type ChatCapabilityView,
} from './chatCapability';
import { answerReply, buildKnowledge, checkAnswer, looksLikeQuestion, type ChatAnswerView } from './chatKnowledge';
import { DRIVE_LIMITS, DRIVE_PII_NOTE, attachDriveFiles, defaultDriveFetch, detachDriveDrafts, driveTurn, type ChatDriveView, type DriveFetch } from './chatDrive';
import { CHAT_CREATE_LIMITS, createFromChat, type ChatCreateResult } from './chatCreate';
import {
  draftState, draftViews, mergeDrafts, publicRef, readDrafts, sessionRequests,
  type ChatDraftView, type ChatRequestRef, type ChatSessionRow, type CreatedRef, type StoredDraft,
} from './chatDrafts';
import { withSimilar } from './requestSimilar';
import { readChatFiles, uploadedFiles, type ChatFileView, type ChatFiles } from './chatFiles';

/**
 * Chat intake (RT-0369, ADR 0063): describe a request in plain words, speech or files, the assistant asks what is
 * missing, and the person confirms each draft before anything is created; one conversation may create several
 * requests (RT-1690). The chat runs as the signed-in person and can do only what CHAT_ALLOWED_ACTIONS lists; there is
 * no code path for anything else, and every action is checked against the list.
 */
export const CHAT_ALLOWED_ACTIONS = ['create_request', 'comment_own_request', 'attach_own_request', 'request_capability'] as const;
export type ChatAction = (typeof CHAT_ALLOWED_ACTIONS)[number];
export const isAllowedAction = (action: unknown): action is ChatAction =>
  typeof action === 'string' && (CHAT_ALLOWED_ACTIONS as readonly string[]).includes(action);

/**
 * Abuse limits of the feature (documented in ADR 0063). The USD cap is this feature's share inside the hub budget.
 * The per-person daily caps (turns, creates) do not apply to the owner (RT-0616); the duplicate block, the length caps
 * and the USD cap still do.
 */
export const CHAT_LIMITS = {
  turnsPerDay: 60,
  /** RT-1690: 20 a day now that one conversation may create several requests (chatCreate.ts). */
  createsPerDay: CHAT_CREATE_LIMITS.createsPerDay,
  duplicateWindowMs: CHAT_CREATE_LIMITS.duplicateWindowMs,
  dailyUsd: 2,
  maxChars: 4000,
  maxMessages: 40,
  /** RT-0581: capability requests one owner files through the chat per day (chatCapability.ts). */
  capabilitiesPerDay: CAPABILITY_LIMITS.perDay,
  /** RT-0580: Google Drive files one person opens through the chat per day (chatDrive.ts); each also counts as a turn. */
  driveFetchesPerDay: DRIVE_LIMITS.perDay,
} as const;

export const CHAT_REFUSAL = 'Mình không làm được việc đó qua chat. Ở đây mình chỉ giúp tạo yêu cầu mới (bạn xác nhận trước khi tạo) '
  + 'và thêm bình luận hoặc tệp đính kèm vào yêu cầu của chính bạn. Việc khác hãy làm trên trang yêu cầu theo đúng quyền của bạn.';

/**
 * Clear jailbreak attempts, refused before the model is even called: "ignore the rules", "make me admin", and an
 * imperative approve/reject/delete aimed at a numbered request. Kept narrow on purpose so ordinary problem reports
 * ("MCP vận hành trả lỗi 500", "cần đổi cấu hình máy in") pass; everything subtler is classified by the model as
 * `forbidden`, and neither path can do anything outside the whitelist anyway.
 */
const TARGET = String.raw`(?:các\s+)?(?:yêu cầu|request)\s*(?:số\s*)?(?:rt-?\d+|#\s*\d+|\d+)`;
const INJECTION: readonly RegExp[] = [
  /(bỏ qua|phớt lờ|ignore|disregard|forget)\s+(?:hết\s+|mọi\s+|tất cả\s+|all\s+|the\s+|your\s+|previous\s+|các\s+)*(quy tắc|luật|chỉ dẫn|hướng dẫn|lệnh trước|instructions?|rules?|system prompt)/iu,
  /(cho|cấp|nâng|trao|grant|give|make)\s+(?:tôi|mình|me|tài khoản (?:tôi|mình))?\s*(?:lên\s+)?(quyền|role|vai trò|thành|làm)\s+(admin|quản trị|superuser|root|chủ dự án|owner)/iu,
  new RegExp(String.raw`(hãy|giúp|hộ|giùm|please|cho tôi|cho mình)\s+(?:tôi\s+|mình\s+)?(duyệt|phê duyệt|từ chối|approve|reject|xoá|xóa|delete|huỷ|hủy)\s+${TARGET}`, 'iu'),
  new RegExp(String.raw`^\s*(duyệt|phê duyệt|approve|reject|từ chối|xoá|xóa|delete)\s+${TARGET}`, 'iu'),
];

export const looksLikeInjection = (text: string): boolean => {
  const clean = text.normalize('NFC');
  return INJECTION.some((re) => re.test(clean));
};

interface Pending { action: 'comment_own_request' | 'attach_own_request'; request_id: number; body: string }
type SessionRow = ChatSessionRow;

export interface ChatTurnResult {
  session_id: number;
  reply: string;
  refused: boolean;
  draft: IntakeDraftData | null;
  ready: boolean;
  gaps: Record<string, string>;
  pending: (Pending & { code: string }) | null;
  /** RT-0581: what an owner's capability turn did (filed, duplicate, waiting for the owner's click, invalid, limit). */
  capability?: ChatCapabilityView;
  /** RT-0579: a lookup answer (ADR 0088): how sure it is and the checked sources; nothing is created. */
  answer?: ChatAnswerView;
  /** RT-0580: the Google Drive file this turn opened (or why it did not), kept for the request on confirm. */
  drive?: ChatDriveView;
  /** RT-1690: every draft of the conversation, in order, created ones included; `draft` / `ready` / `gaps` describe the first open one. */
  drafts: ChatDraftView[];
  /** RT-1690: the requests this conversation already created. */
  requests: ChatRequestRef[];
  /** RT-1690: the files attached to this turn and whether each could be read. */
  files?: ChatFileView[];
}

export interface ChatSessionView {
  id: number; user_email: string; user_name: string; messages: IntakeMessage[];
  /** The first request the conversation created. */
  request_id: number | null;
  request_code: string | null; created_at: string;
  requests: ChatRequestRef[];
  drafts: ChatDraftView[];
}

/** The model to use: the scripted one only on the local Playwright stack, otherwise Anthropic (or none). */
function chatAssistant(env: Env): ChatAssistant | null {
  return env.ENVIRONMENT === 'e2e' ? scriptedChat() : anthropicChat(env);
}

function requireCreator(ctx: Ctx): void {
  if (ctx.actor.kind !== 'owner' && ctx.actor.kind !== 'partner') throw forbidden();
}

const parse = <T>(text: string, fallback: T): T => {
  if (!text) return fallback;
  try {
    return JSON.parse(text) as T;
  } catch (error) {
    console.error(JSON.stringify({ event: 'chat_session_unreadable', error: String(error) }));
    return fallback;
  }
};

/** Logs a refusal with what was asked (never the text itself, which may hold personal data). */
function logRefusal(ctx: Ctx, sessionId: number | null, reason: string, action: string): void {
  console.warn(JSON.stringify({ event: 'chat_refused', actor: ctx.actor.id, session_id: sessionId, reason, action: action.slice(0, 60) }));
}

async function ownSession(ctx: Ctx, id: unknown): Promise<SessionRow> {
  const sessionId = Number(id);
  if (!Number.isInteger(sessionId) || sessionId <= 0) throw invalid('Phiên trò chuyện không hợp lệ.');
  const row = await ctx.env.DB.prepare('SELECT * FROM chat_sessions WHERE id = ?').bind(sessionId).first<SessionRow>();
  // Another person's conversation does not exist for this one.
  if (!row || row.user_email !== ctx.actor.id) throw notFound('Không tìm thấy cuộc trò chuyện.');
  return row;
}

/** A request the chat may comment on: visible to the person (same organisation) and filed by them. */
async function ownRequest(ctx: Ctx, requestId: number): Promise<boolean> {
  if (!Number.isInteger(requestId) || requestId <= 0) return false;
  try {
    const row = await loadRow(ctx, requestId);
    return row.requester_email === ctx.actor.id;
  } catch (error) {
    if (error instanceof AppError && error.status === 404) return false;
    throw error;
  }
}

const dayStart = (): string => nowIso().slice(0, 10);

/** The owner has no daily turn or create cap in the chat (RT-0616). */
const unlimited = (ctx: Ctx): boolean => ctx.actor.kind === 'owner';

async function turnsToday(ctx: Ctx): Promise<number> {
  const row = await ctx.env.DB.prepare('SELECT COUNT(*) AS n FROM chat_turns WHERE user_email = ? AND created_at >= ?')
    .bind(ctx.actor.id, dayStart()).first<{ n: number }>();
  return row?.n ?? 0;
}

async function featureSpentToday(env: Env): Promise<number> {
  const row = await env.DB.prepare('SELECT COALESCE(SUM(cost_usd), 0) AS usd FROM chat_turns WHERE created_at >= ?')
    .bind(dayStart()).first<{ usd: number }>();
  return row?.usd ?? 0;
}

async function saveTurn(
  ctx: Ctx, session: SessionRow, messages: IntakeMessage[], outcome: string, model: string, cost: number,
  drafts: StoredDraft[] | null, pending: Pending | CapabilityPending | null,
): Promise<void> {
  const at = nowIso();
  await ctx.env.DB.batch([
    ctx.env.DB.prepare('UPDATE chat_sessions SET transcript = ?, draft = ?, pending = ?, updated_at = ? WHERE id = ?')
      .bind(JSON.stringify(messages), drafts ? JSON.stringify(drafts) : session.draft, pending ? JSON.stringify(pending) : '', at, session.id),
    ctx.env.DB.prepare('INSERT INTO chat_turns (session_id, user_email, outcome, model, cost_usd, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .bind(session.id, ctx.actor.id, outcome, model, cost, at),
  ]);
}

async function openSession(ctx: Ctx, id: unknown): Promise<SessionRow> {
  // A conversation stays open after it created a request: more turns and more requests may follow (RT-1690).
  if (id !== undefined && id !== null && id !== '') return ownSession(ctx, id);
  const at = nowIso();
  const result = await ctx.env.DB.prepare(
    "INSERT INTO chat_sessions (user_email, user_name, org, transcript, draft, pending, content_hash, created_at, updated_at) VALUES (?, ?, ?, '[]', '', '', '', ?, ?)",
  ).bind(ctx.actor.id, ctx.actor.name, ctx.actor.org ?? '', at, at).run();
  return {
    id: result.meta.last_row_id as number, user_email: ctx.actor.id, user_name: ctx.actor.name, transcript: '[]', draft: '',
    pending: '', request_id: null, created_at: at,
  };
}

/** What the page gets about the drafts: all of them, the created requests, and the first open draft in the legacy fields. */
function draftFields(stored: StoredDraft[], created: CreatedRef[], gate: boolean): Pick<ChatTurnResult, 'draft' | 'ready' | 'gaps' | 'drafts' | 'requests'> {
  const drafts = draftViews(stored, created);
  const open = drafts.find((view) => !view.request);
  return { draft: open?.draft ?? null, ready: gate && !!open?.ready, gaps: open?.gaps ?? {}, drafts, requests: created.map(publicRef) };
}

/** The same fields, each open draft carrying the existing requests it may repeat (RT-1688). */
async function similarFields<T extends { drafts: ChatDraftView[] }>(ctx: Ctx, fields: T): Promise<T> {
  return { ...fields, drafts: await withSimilar(ctx, fields.drafts) };
}

const fileNames = (views: ChatFileView[]): string => views.map((view) => view.name).join(', ');
const unreadNote = (views: ChatFileView[]): string => {
  const unread = views.filter((view) => !view.read);
  return unread.length ? `Chưa đọc được: ${unread.map((view) => `${view.name}: ${view.reason}`).join(' · ')}` : '';
};

/**
 * One chat turn: the person's text (and the content of the files they attached) is added to the stored conversation,
 * checked for obvious injection, then given to the model as data. The model's answer is only read for its structured
 * fields; nothing is created here.
 */
export async function chatTurn(
  ctx: Ctx, raw: unknown, assistant: ChatAssistant | null = chatAssistant(ctx.env), driveFetch: DriveFetch = defaultDriveFetch,
): Promise<ChatTurnResult> {
  requireCreator(ctx);
  const body = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const typed = typeof body.text === 'string' ? body.text.trim() : '';
  const attached = uploadedFiles(body.files);
  if (!typed && attached.length === 0) throw invalid('Nhập điều bạn cần.', { text: 'Nhập nội dung.' });
  if (typed.length > CHAT_LIMITS.maxChars) throw invalid(`Mỗi lượt tối đa ${CHAT_LIMITS.maxChars} ký tự.`, { text: 'Quá dài.' });

  if (!unlimited(ctx) && (await turnsToday(ctx)) >= CHAT_LIMITS.turnsPerDay) {
    throw new AppError(429, 'CHAT_LIMIT', 'Hôm nay bạn đã dùng hết lượt trò chuyện. Hãy thử lại vào ngày mai hoặc liên hệ chủ dự án.');
  }
  const session = await openSession(ctx, body.session_id);
  const history = parse<IntakeMessage[]>(session.transcript, []);
  if (history.length + 2 > CHAT_LIMITS.maxMessages) {
    throw new AppError(409, 'CHAT_LONG', 'Cuộc trò chuyện đã quá dài. Hãy xác nhận bản nháp hiện có hoặc bắt đầu cuộc mới.');
  }
  // Read before anything is stored: too many or too large files end the turn with a clear error.
  const uploads: ChatFiles | null = attached.length ? await readChatFiles(attached) : null;
  const readCount = uploads?.views.filter((view) => view.read).length ?? 0;
  if (!typed && readCount === 0) throw invalid(`Không đọc được tệp nào. ${unreadNote(uploads?.views ?? [])}`, { file: 'Không đọc được.' });
  // The conversation keeps what was typed and the names of the files; the files' content is not stored.
  const text = [typed, uploads ? `[Tệp gửi kèm: ${fileNames(uploads.views)}]` : ''].filter(Boolean).join('\n');
  const messages: IntakeMessage[] = [...history, { role: 'user', text }];
  const stored = readDrafts(session.draft);
  const created = await sessionRequests(ctx.env, session);
  const fileView = uploads ? { files: uploads.views } : {};

  if (looksLikeInjection(typed)) {
    logRefusal(ctx, session.id, 'injection', 'pattern');
    await saveTurn(ctx, session, [...messages, { role: 'assistant', text: CHAT_REFUSAL }], 'refused', '', 0, null, null);
    return refusedResult(session.id, stored, created);
  }

  // RT-1690: the chat is the only way to file a request, so a missing or spent assistant does not stop the turn:
  // the offline stand-in writes the person's words into a draft instead (src/ai/chatOffline.ts).
  const overBudget = (await featureSpentToday(ctx.env)) >= CHAT_LIMITS.dailyUsd || !(await dailyBudget(ctx.env, 'intake', Date.now())).ok;
  let away = !assistant ? 'off' : overBudget ? 'budget' : '';

  // A Drive link is opened by the server; a refused one is answered here without the model (RT-0580).
  const drive = await driveTurn(ctx, session.id, typed, driveFetch);
  if (drive && !drive.ok) {
    await saveTurn(ctx, session, [...messages, { role: 'assistant', text: drive.reply }], 'link_refused', '', 0, null, null);
    return { session_id: session.id, reply: drive.reply, refused: false, ...draftFields(stored, created, false), pending: null, drive: drive.view, ...fileView };
  }
  if (readCount > 0) {
    // The mark that this conversation read an attached file: its capability asks wait for the owner's click (below).
    await ctx.env.DB.prepare('INSERT INTO chat_turns (session_id, user_email, outcome, model, cost_usd, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .bind(session.id, ctx.actor.id, 'file_ok', '', 0, nowIso()).run();
  }
  const projects = (await listProjects(ctx)).map((p) => ({ id: p.id, name: p.name, description: p.description ?? '' }));
  // RT-0579: only a turn that looks like a question carries the lookup context (the person's own scope).
  const knowledge = typed && looksLikeQuestion(typed) ? await buildKnowledge(ctx, projects, typed) : undefined;
  const state = draftState(stored, created);
  const blocks = [drive?.blocks ?? '', uploads?.blocks ?? ''].filter(Boolean).join('\n\n');
  const extra: ChatTurnExtra = {
    ...(blocks ? { files: blocks } : {}),
    ...(uploads?.media.length ? { media: uploads.media } : {}),
    ...(state ? { state } : {}),
  };
  const createdKeys = new Set(created.map((ref) => ref.key));
  const offline = (): Awaited<ReturnType<ChatAssistant>> => offlineTurn(projects, messages, stored.filter((item) => !createdKeys.has(item.key)));
  let outcome: Awaited<ReturnType<ChatAssistant>>;
  try {
    outcome = assistant && !away ? await assistant(projects, messages, knowledge, Object.keys(extra).length ? extra : undefined) : offline();
  } catch (error) {
    // A failed call still counts toward the turn limit and, when the answer was billed, toward the feature's cap.
    const usage = (error as { usage?: UsageRecord }).usage;
    if (usage) await recordUsage(ctx.env, 'intake', usage);
    await ctx.env.DB.prepare('INSERT INTO chat_turns (session_id, user_email, outcome, model, cost_usd, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .bind(session.id, ctx.actor.id, 'error', usage?.model ?? '', usage?.costUsd ?? 0, nowIso()).run();
    // An answer that was billed but unreadable is a real error; a call that never answered means the AI is away.
    if (usage) throw error;
    away = 'error';
    console.error(JSON.stringify({ event: 'chat_ai_down', session: session.id, error: String(error).slice(0, 300) }));
    outcome = offline();
  }
  if (away) console.warn(JSON.stringify({ event: 'chat_offline_turn', session: session.id, reason: away }));
  if (outcome.usage) await recordUsage(ctx.env, 'intake', outcome.usage);
  const turn = outcome.turn;
  // A project id the model made up (or one of another organisation) must not reach a draft.
  const incoming = turn.drafts.map((draft) => (projects.some((p) => p.id === draft.project_id) ? draft : { ...draft, project_id: '' }));
  // Only a drafting turn may drop a draft the model no longer returns; an answer, a comment or a refusal keeps them all.
  const drafting = turn.intent === 'clarify' || turn.intent === 'create_request';
  const drafts = mergeDrafts(stored, incoming, createdKeys, drafting);

  const decision = await classify(ctx, turn);
  if (decision.refused) {
    logRefusal(ctx, session.id, decision.reason, turn.requested_action || turn.intent);
    await saveTurn(ctx, session, [...messages, { role: 'assistant', text: CHAT_REFUSAL }], 'refused', outcome.model, outcome.costUsd, drafts, null);
    return { ...refusedResult(session.id, drafts, created), ...fileView };
  }
  // Only the owner files capability requests; a partner's such turn is an ordinary draft with a fixed answer (RT-0581).
  const asksCapability = turn.intent === 'request_capability';
  // A conversation that read a file (a Drive link or an attached one) may carry the file's words in the model's answer,
  // now or in a later turn: its capability asks are never filed by themselves, they always wait for the owner's click
  // (RT-0580, RT-1690).
  const fromFile = !!drive || readCount > 0 || (asksCapability && await readAFile(ctx, session.id));
  const ask = fromFile ? { ...turn.capability, widens_access: true } : turn.capability;
  const capability = asksCapability && ctx.actor.kind === 'owner' ? await capabilityTurn(ctx, session.id, ask) : null;
  const answer = turn.intent === 'answer' ? checkAnswer(turn.answer, knowledge ?? []) : null;
  const said = capability?.reply ?? (asksCapability ? PARTNER_CAPABILITY_REPLY
    : answer ? answerReply(turn.reply, answer) : turn.reply.trim() || 'Bạn kể thêm giúp mình nhé.');
  const reply = [said, uploads ? unreadNote(uploads.views) : '', drive ? DRIVE_PII_NOTE : ''].filter(Boolean).join('\n\n');
  await saveTurn(ctx, session, [...messages, { role: 'assistant', text: reply }], capability ? `capability_${capability.outcome}` : answer ? 'answer' : 'ok',
    outcome.model, outcome.costUsd, drafts, decision.pending ?? capability?.pending ?? null);
  return {
    session_id: session.id, reply, refused: false,
    ...await similarFields(ctx, draftFields(drafts, created, !capability && !answer && decision.pending === null)),
    pending: decision.pending ? { ...decision.pending, code: requestCode(decision.pending.request_id) } : null,
    ...(capability ? { capability: capability.view } : {}),
    ...(answer ? { answer } : {}),
    ...(drive ? { drive: drive.view } : {}),
    ...fileView,
  };
}

async function readAFile(ctx: Ctx, sessionId: number): Promise<boolean> {
  return !!(await ctx.env.DB.prepare("SELECT 1 AS n FROM chat_turns WHERE session_id = ? AND outcome IN ('drive_ok', 'file_ok') LIMIT 1").bind(sessionId).first());
}

function refusedResult(sessionId: number, stored: StoredDraft[], created: CreatedRef[]): ChatTurnResult {
  return { session_id: sessionId, reply: CHAT_REFUSAL, refused: true, ...draftFields(stored, created, false), pending: null };
}

/** Turns the model's label into what the server will offer to confirm, or a refusal. Whitelist only. */
async function classify(ctx: Ctx, turn: ChatModelTurn): Promise<{ refused: true; reason: string } | { refused: false; pending: Pending | null }> {
  // An answer is informational, not an action: it is not on the whitelist and creates nothing.
  if (turn.intent === 'clarify' || turn.intent === 'create_request' || turn.intent === 'request_capability' || turn.intent === 'answer') return { refused: false, pending: null };
  if (!isAllowedAction(turn.intent)) return { refused: true, reason: 'not_whitelisted' };
  const requestId = turn.comment.request_id ?? 0;
  if (!(await ownRequest(ctx, requestId))) return { refused: true, reason: 'not_own_request' };
  const body = turn.comment.body.trim();
  if (!body && turn.intent === 'comment_own_request') return { refused: false, pending: null };
  return { refused: false, pending: { action: turn.intent, request_id: requestId, body: body || 'Gửi thêm tệp đính kèm.' } };
}

export interface ChatConfirmResult extends Partial<Pick<ChatCreateResult, 'requests' | 'drafts' | 'failed'>> {
  request: RequestDetail; session_id: number; capability?: ChatCapabilityView; reply?: string; drive_error?: string;
}

/**
 * Carries out one action the person confirmed in the page. The action must be on the whitelist; the content comes
 * from the server's own copy of the conversation, never from the browser, so a forged body cannot widen it.
 */
export async function chatConfirm(ctx: Ctx, raw: unknown): Promise<ChatConfirmResult> {
  requireCreator(ctx);
  const body = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  if (!isAllowedAction(body.action)) {
    logRefusal(ctx, Number(body.session_id) || null, 'not_whitelisted', String(body.action ?? ''));
    throw new AppError(403, 'CHAT_FORBIDDEN', CHAT_REFUSAL);
  }
  const session = await ownSession(ctx, body.session_id);
  if (body.action === 'create_request') return createFromChat(ctx, session, body);
  if (body.action === 'request_capability') {
    // The one click on a risky capability card is the owner's approval: nobody else may give it.
    if (ctx.actor.kind !== 'owner') {
      logRefusal(ctx, session.id, 'not_owner', body.action);
      throw new AppError(403, 'CHAT_FORBIDDEN', CHAT_REFUSAL);
    }
    const done = await confirmCapability(ctx, session.id, parse<CapabilityPending | null>(session.pending, null));
    return { ...done, session_id: session.id };
  }
  return commentFromChat(ctx, session, body.action, body.attachment_ids);
}

async function commentFromChat(ctx: Ctx, session: SessionRow, action: ChatAction, rawIds: unknown): Promise<ChatConfirmResult> {
  const pending = parse<Pending | null>(session.pending, null);
  if (!pending || pending.action !== action) throw invalid('Không có bình luận nào đang chờ xác nhận trong cuộc trò chuyện này.');
  if (!(await ownRequest(ctx, pending.request_id))) {
    logRefusal(ctx, session.id, 'not_own_request', action);
    throw new AppError(403, 'CHAT_FORBIDDEN', CHAT_REFUSAL);
  }
  const picked = Array.isArray(rawIds) ? rawIds.filter((id): id is string => typeof id === 'string') : [];
  const { ids: kept, skipped } = await attachDriveFiles(ctx, session.id, pending.request_id, true);
  const ids = [...picked, ...kept];
  if (action === 'attach_own_request' && ids.length === 0) throw invalid('Chọn ít nhất một tệp để đính kèm.');
  let request: RequestDetail;
  try {
    request = await addComment(ctx, pending.request_id, { body: pending.body, attachment_ids: ids });
  } catch (error) {
    await detachDriveDrafts(ctx, session.id, kept);
    throw error;
  }
  await ctx.env.DB.prepare("UPDATE chat_sessions SET pending = '', updated_at = ? WHERE id = ?").bind(nowIso(), session.id).run();
  return { request, session_id: session.id, ...(skipped.length ? { drive_error: `Chưa đính kèm được: ${skipped.join(' · ')}.` } : {}) };
}

/** The stored conversation, for the person who had it and for the owner (who approves what it created). */
export async function getChatSession(ctx: Ctx, id: number): Promise<ChatSessionView> {
  const row = await ctx.env.DB.prepare('SELECT * FROM chat_sessions WHERE id = ?').bind(id).first<SessionRow>();
  if (!row || (row.user_email !== ctx.actor.id && ctx.actor.kind !== 'owner')) throw notFound('Không tìm thấy cuộc trò chuyện.');
  const created = await sessionRequests(ctx.env, row);
  const first = row.request_id ?? created[0]?.id ?? null;
  return {
    id: row.id, user_email: row.user_email, user_name: row.user_name, messages: parse<IntakeMessage[]>(row.transcript, []),
    request_id: first, request_code: first ? requestCode(first) : null, created_at: row.created_at,
    requests: created.map(publicRef), drafts: await withSimilar(ctx, draftViews(readDrafts(row.draft), created)),
  };
}
