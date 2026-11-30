import type { ChatCapabilityAsk } from '../ai/chat';
import { AppError, invalid, nowIso } from '../env';
import { PRIORITIES, STATUS_LABELS, TERMINAL_STATUSES, requestCode, type Priority, type RequestDetail, type Status } from '../shared';
import { listProjects } from './admin';
import { fileProposal } from './aiLoop';
import { destructiveWord, normalizeText } from './autoApprove';
import { eventStmt, type Ctx } from './context';
import { getRequest } from './requests';
import { act, addComment } from './workflow';

/**
 * Capability requests from the chat (RT-0581, ADR 0084): the owner tells the chat that the hub's AI lacks a tool, key,
 * access or feature, and the chat files the grant request itself. The model only labels the turn; everything it filled
 * in is checked here. A grant that does not widen access is filed at once and approved by the existing grant policy
 * (RT-0451) only when it is plainly read-only (an allowlist, see isReadOnlyAsk); anything else is filed only when the
 * owner clicks, held from the AI pre-review (owner_hold), and that click is the owner's own approval through the
 * normal approve transition. Every grant is marked "Gỡ chặn" and can be rejected or
 * cancelled on the request page.
 */

export const CAPABILITY_LIMITS = { perDay: 10, maxItems: 10, itemChars: 300, whyChars: 1000 } as const;

const clip = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

/**
 * Words that make a capability request risky wherever they appear (items or reason): write, edit or admin access, root
 * or full access, deleting or resetting, keys, tokens and credentials, running commands or migrations, rotating or
 * revoking. The grant auto-approval's destructive words (autoApprove.ts) count too. Spelling variants (xóa/xoá) match.
 */
export const CAPABILITY_RISK_WORDS: readonly string[] = [
  'write', 'writes', 'ghi', 'quyền ghi', 'sửa', 'sửa dữ liệu', 'chỉnh sửa', 'cập nhật', 'update', 'edit', 'modify', 'insert', 'upsert',
  'create', 'tạo', 'thêm dữ liệu', 'admin', 'administrator', 'quản trị', 'superuser', 'sudo', 'root', 'toàn quyền', 'full access',
  'xoá', 'delete', 'drop', 'truncate', 'purge', 'wipe', 'reset', 'destroy', 'huỷ', 'phá huỷ', 'đặt lại',
  'secret', 'secrets', 'khoá bí mật', 'private key', 'password', 'mật khẩu', 'token', 'tokens', 'api key', 'khoá api', 'khoá',
  'credential', 'credentials', 'chạy lệnh', 'execute', 'exec', 'shell', 'ssh', 'migration', 'migrations', 'migrate',
  'production write', 'rotate', 'revoke', 'thu hồi',
  'gửi', 'send', 'post', 'push', 'notify', 'thông báo', 'email', 'deploy', 'triển khai',
];

/**
 * Words that say an item is read-only access. A capability is filed without the owner's click only when EVERY item
 * has one of these, no risk word appears anywhere and the model did not flag it (an allowlist, not a blocklist).
 */
export const CAPABILITY_READ_WORDS: readonly string[] = [
  'đọc', 'chỉ đọc', 'xem', 'tra cứu', 'liệt kê', 'theo dõi', 'read', 'read-only', 'readonly', 'view', 'list', 'get', 'inspect', 'lookup', 'look up',
];

const wordRes = (words: readonly string[]) => words.map((word) => {
  const pattern = normalizeText(word).replace(/[-\s]/g, '[-\\s]?');
  return [word, new RegExp(`(?<![\\p{L}\\p{N}])${pattern}(?![\\p{L}\\p{N}])`, 'u')] as const;
});
const RISK_RE = wordRes(CAPABILITY_RISK_WORDS);
const READ_RE = wordRes(CAPABILITY_READ_WORDS);

/** The first risk word in the text (this list, then the grant auto-approval's destructive words), or null. */
export function capabilityRiskWord(text: string): string | null {
  const normal = normalizeText(text);
  for (const [word, re] of RISK_RE) if (re.test(normal)) return word;
  return destructiveWord(text);
}

/** Whether one item reads as read-only access (has a read word). */
export const readsOnly = (item: string): boolean => {
  const normal = normalizeText(item);
  return READ_RE.some(([, re]) => re.test(normal));
};

/** Why an ask needs the owner's click, or '' when it may be filed by the existing grant policy. */
export function capabilityRisk(ask: { missing: readonly string[]; why: string; widens_access: boolean }): string {
  if (ask.widens_access) return 'mở rộng quyền hoặc có thao tác phá huỷ';
  const word = capabilityRiskWord(`${ask.missing.join('\n')}\n${ask.why}`);
  if (word) return `có "${word}"`;
  const unclear = ask.missing.find((item) => !readsOnly(item));
  if (unclear !== undefined) return `không rõ là quyền chỉ đọc ("${clip(unclear, 60)}")`;
  return '';
}

/** The fixed answer to a partner who asks for a capability: only the owner may (RT-0581). */
export const PARTNER_CAPABILITY_REPLY = 'Chỉ chủ dự án mới xin cấp công cụ, khoá hay quyền cho trợ lý AI qua chat. '
  + 'Bạn vẫn gửi được nội dung này như một yêu cầu thường: mô tả thêm điều cần làm rồi xác nhận bản nháp.';

/** A capability request checked by the server, as stored in chat_sessions.pending while it waits for the owner. */
export interface CapabilityPending {
  action: 'request_capability';
  project_id: string;
  missing: string[];
  why: string;
  blocked_request_id: number | null;
  risky: boolean;
  /** Why it is risky ('' when not): the model's flag or the risk word found. */
  risk_reason: string;
}

/** What the chat page shows about a capability turn or confirm. */
export interface ChatCapabilityView {
  state: 'filed' | 'duplicate' | 'pending' | 'invalid' | 'limit';
  project_id: string;
  missing: string[];
  risky: boolean;
  risk_reason: string;
  blocked_request_id: number | null;
  blocked_code: string | null;
  /** The request filed, or the open request that already covers it. */
  request_id: number | null;
  code: string | null;
  /** The request's status after this step (filed or duplicate), so the page never claims an approval that failed. */
  status: Status | null;
}

export interface CapabilityTurn { outcome: ChatCapabilityView['state']; reply: string; pending: CapabilityPending | null; view: ChatCapabilityView }

type Checked = { ok: true; value: CapabilityPending; priority: Priority } | { ok: false; reply: string; value: CapabilityPending };

/** The blocked request, only when it exists and is still open; a made-up or closed one is dropped, not an error. */
async function openBlocked(ctx: Ctx, id: unknown): Promise<{ id: number; priority: string } | null> {
  const number = typeof id === 'number' ? id : Number.NaN;
  if (!Number.isInteger(number) || number <= 0) return null;
  const row = await ctx.env.DB.prepare(
    `SELECT id, priority FROM requests WHERE id = ? AND status NOT IN (${TERMINAL_STATUSES.map(() => '?').join(', ')})`,
  ).bind(number, ...TERMINAL_STATUSES).first<{ id: number; priority: string }>();
  return row ?? null;
}

/** Never trusts the model: project, items, blocked request and risk are all decided here. */
async function check(ctx: Ctx, raw: Partial<ChatCapabilityAsk> | null | undefined): Promise<Checked> {
  const ask = raw ?? {};
  const projectId = typeof ask.project_id === 'string' ? ask.project_id.trim() : '';
  const items = (Array.isArray(ask.missing) ? ask.missing : [])
    .map((item) => (typeof item === 'string' ? item.trim() : '')).filter(Boolean);
  const missing = items.slice(0, CAPABILITY_LIMITS.maxItems).map((item) => clip(item, CAPABILITY_LIMITS.itemChars));
  const why = clip(typeof ask.why === 'string' ? ask.why.trim() : '', CAPABILITY_LIMITS.whyChars);
  const blocked = await openBlocked(ctx, ask.blocked_request_id);
  // Items beyond the cap are checked too, so a risky 11th item cannot hide.
  const reason = capabilityRisk({ missing: items, why, widens_access: ask.widens_access !== false });
  const value: CapabilityPending = {
    action: 'request_capability', project_id: projectId, missing, why, blocked_request_id: blocked?.id ?? null,
    risky: reason !== '', risk_reason: reason,
  };
  const projects = await listProjects(ctx);
  if (!projects.some((p) => p.id === projectId)) {
    return { ok: false, value, reply: 'Mình chưa rõ dự án nào phải cấp cho trợ lý AI. Bạn nói tên dự án giúp mình nhé.' };
  }
  if (items.length === 0) {
    return { ok: false, value, reply: 'Bạn nêu cụ thể trợ lý AI đang thiếu gì (công cụ, khoá, quyền hay tính năng) nhé.' };
  }
  if (items.length > CAPABILITY_LIMITS.maxItems) {
    return { ok: false, value, reply: `Danh sách quá dài (tối đa ${CAPABILITY_LIMITS.maxItems} mục). Hãy tách thành vài yêu cầu nhỏ hơn.` };
  }
  const asked: Priority = blocked && (PRIORITIES as readonly string[]).includes(blocked.priority) ? blocked.priority as Priority : 'normal';
  return { ok: true, value, priority: asked };
}

/** Capability requests this owner filed through the chat today (the daily cap). */
async function filedToday(ctx: Ctx): Promise<number> {
  const row = await ctx.env.DB.prepare(
    "SELECT COUNT(*) AS n FROM chat_turns WHERE user_email = ? AND outcome = 'capability_filed' AND created_at >= ?",
  ).bind(ctx.actor.id, nowIso().slice(0, 10)).first<{ n: number }>();
  return row?.n ?? 0;
}

const LIMIT_TEXT = `Hôm nay đã tạo đủ ${CAPABILITY_LIMITS.perDay} yêu cầu cấp năng lực qua chat. Hãy tạo thêm trên trang yêu cầu hoặc thử lại vào ngày mai.`;

/** Structured trace of every decision (never the free text: it may hold personal data). */
function logDecision(ctx: Ctx, sessionId: number, outcome: string, risky: boolean, requestId: number | null): void {
  console.info(JSON.stringify({ event: 'chat_capability', actor: ctx.actor.id, session_id: sessionId, outcome, risky, request_id: requestId }));
}

const view = (value: CapabilityPending, state: ChatCapabilityView['state'], requestId: number | null = null, status: Status | null = null): ChatCapabilityView => ({
  state, project_id: value.project_id, missing: value.missing, risky: value.risky, risk_reason: value.risk_reason,
  blocked_request_id: value.blocked_request_id, blocked_code: value.blocked_request_id ? requestCode(value.blocked_request_id) : null,
  request_id: requestId, code: requestId ? requestCode(requestId) : null, status,
});

async function statusOf(ctx: Ctx, id: number): Promise<Status | null> {
  const row = await ctx.env.DB.prepare('SELECT status FROM requests WHERE id = ?').bind(id).first<{ status: Status }>();
  return row?.status ?? null;
}

export type Approve = (ctx: Ctx, id: number, note: string) => Promise<unknown>;
const approveAsOwner: Approve = (ctx, id, note) => act(ctx, id, 'approve', { note });

const AUTO_FOOTER = '_Yêu cầu cấp năng lực do trợ lý chat AI lập theo lời chủ dự án (RT-0581): không mở rộng quyền, đã duyệt theo chính sách cấp quyền hiện có (RT-0451). Không muốn thì từ chối hoặc huỷ trên trang yêu cầu. Yêu cầu bị chặn làm tiếp khi yêu cầu này xong._';
const OWNER_FOOTER = '_Yêu cầu cấp năng lực do trợ lý chat AI lập theo lời chủ dự án (RT-0581): mở rộng quyền hoặc có thao tác phá huỷ nên chỉ tạo khi chủ dự án bấm duyệt; từ chối hoặc huỷ trên trang yêu cầu để đảo ngược._';

/** Files the grant through the AI loop's door (duplicate check, origin 'ai_grant', "Gỡ chặn"). */
async function file(
  ctx: Ctx, sessionId: number, value: CapabilityPending, priority: Priority, ownerApproves: boolean, approve: Approve = approveAsOwner,
): Promise<CapabilityTurn> {
  const blocked = value.blocked_request_id ? requestCode(value.blocked_request_id) : '';
  const list = value.missing.map((m) => `- ${m}`).join('\n');
  const filed = await fileProposal(ctx.env, {
    project_id: value.project_id,
    priority,
    title: clip(`Cấp cho trợ lý AI: ${value.missing.join(', ')}`, 150),
    description: [
      `Chủ dự án yêu cầu qua chat AI (hội thoại #${sessionId}, /chat/${sessionId}): trợ lý AI của hệ thống thiếu:\n${list}`,
      value.why ? `**Lý do (theo cuộc trò chuyện):** ${value.why}` : '',
      blocked ? `Đang chặn ${blocked}: xong yêu cầu này thì ${blocked} làm tiếp.` : '',
      value.risky ? `**Mở rộng quyền / phá huỷ:** ${value.risk_reason}.` : '',
    ].filter(Boolean).join('\n\n'),
    business_reason: blocked
      ? `Không có những thứ này, ${blocked} phải chờ người làm tay.`
      : 'Không có những thứ này, trợ lý AI của hệ thống phải chờ người làm tay.',
    acceptance_criteria: `Trợ lý AI dùng được những thứ trên qua bảng quản trị của dự án.${blocked ? `\n${blocked} được xử lý tiếp mà không còn bị chặn.` : ''}`,
    owner_provides: `iMac hoặc phiên cloud cấp: ${value.missing.join('; ')}; rồi bàn giao lại qua handover_project.`,
    grant: true,
    approveNow: !ownerApproves,
    // Explicit, not a footer: the AI pre-review never approves, merges, rejects or asks on a grant held for the owner.
    ownerHold: ownerApproves,
    unblocker: true,
    footer: ownerApproves ? OWNER_FOOTER : AUTO_FOOTER,
  });
  if (filed.duplicateOf !== null) {
    const code = requestCode(filed.duplicateOf);
    logDecision(ctx, sessionId, 'duplicate', value.risky, filed.duplicateOf);
    return {
      outcome: 'duplicate', pending: null, view: view(value, 'duplicate', filed.duplicateOf, await statusOf(ctx, filed.duplicateOf)),
      reply: `Đã có ${code} đang mở cho việc này nên mình không tạo thêm; ${code} được đánh dấu "Gỡ chặn". Mở ${code} để theo dõi.`,
    };
  }
  if (filed.id === null) {
    logDecision(ctx, sessionId, `failed_${filed.reason}`, value.risky, null);
    throw new AppError(409, 'CHAT_CAPABILITY_FAILED', 'Chưa tạo được yêu cầu cấp năng lực. Hãy tạo trên trang yêu cầu.');
  }
  const id = filed.id;
  const code = requestCode(id);
  await eventStmt(ctx, id, 'created_via_chat', `Cấp năng lực qua chat AI · hội thoại #${sessionId} (/chat/${sessionId})`, nowIso()).run();
  if (ownerApproves) {
    try {
      // The owner's click is the owner's approval, through the same transition as the request page.
      await approve(ctx, id, `Chủ dự án duyệt trong chat AI (hội thoại #${sessionId}): ${value.risk_reason || 'mở rộng quyền'}.`);
    } catch (error) {
      // Someone acted on it first (its status changed): their step stands, and the reply says where it is now.
      if (!(error instanceof AppError) || error.status !== 409) throw error;
      console.warn(JSON.stringify({ event: 'chat_capability_approve_skipped', request: id, error: String(error) }));
    }
  }
  const status = await statusOf(ctx, id);
  let linked = !!blocked;
  if (value.blocked_request_id) {
    try {
      await addComment(ctx, value.blocked_request_id, {
        body: `Qua chat AI (hội thoại #${sessionId}): việc này đang chờ ${code} (cấp cho trợ lý AI: ${value.missing.join(', ')}). Xong ${code} thì làm tiếp.`,
      });
    } catch (error) {
      // The grant exists either way; the reply says the link was not written.
      linked = false;
      console.error(JSON.stringify({ event: 'chat_capability_link_failed', request: value.blocked_request_id, grant: id, error: String(error) }));
    }
  }
  logDecision(ctx, sessionId, 'filed', value.risky, id);
  const label = status ? STATUS_LABELS[status] : 'không rõ';
  const how = status !== 'approved'
    ? `nhưng chưa duyệt được: yêu cầu đang ở trạng thái "${label}", mở ${code} để xử lý`
    : ownerApproves ? 'bạn vừa duyệt' : 'đã duyệt theo chính sách cấp quyền hiện có';
  return {
    outcome: 'filed', pending: null, view: view(value, 'filed', id, status),
    reply: `Đã tạo ${code} để cấp cho trợ lý AI: ${value.missing.join(', ')}. Yêu cầu được gắn "Gỡ chặn"`
      + `${linked ? ` và liên kết với ${blocked} đang bị chặn` : ''}, ${how}. Không muốn thì bạn từ chối hoặc huỷ nó trên trang yêu cầu.`,
  };
}

/**
 * The chat turn of an owner the model labelled request_capability. The caller has checked the actor is the owner; a
 * partner's turn never reaches this and is handled as an ordinary draft.
 */
export async function capabilityTurn(ctx: Ctx, sessionId: number, ask: ChatCapabilityAsk | undefined): Promise<CapabilityTurn> {
  const checked = await check(ctx, ask);
  if (!checked.ok) {
    logDecision(ctx, sessionId, 'invalid', checked.value.risky, null);
    return { outcome: 'invalid', reply: checked.reply, pending: null, view: view(checked.value, 'invalid') };
  }
  if ((await filedToday(ctx)) >= CAPABILITY_LIMITS.perDay) {
    logDecision(ctx, sessionId, 'limit', checked.value.risky, null);
    return { outcome: 'limit', reply: LIMIT_TEXT, pending: null, view: view(checked.value, 'limit') };
  }
  if (checked.value.risky) {
    logDecision(ctx, sessionId, 'pending', true, null);
    return {
      outcome: 'pending', pending: checked.value, view: view(checked.value, 'pending'),
      reply: `Việc này mở rộng quyền hoặc có thao tác phá huỷ (${checked.value.risk_reason}) nên mình chưa tạo. `
        + 'Bạn xem lại rồi bấm "Duyệt và tạo yêu cầu" nếu đồng ý.',
    };
  }
  return file(ctx, sessionId, checked.value, checked.priority, false);
}

export interface CapabilityConfirm { request: RequestDetail; capability: ChatCapabilityView; reply: string }

/**
 * The owner's click on a risky capability card. The content is the server's stored pending, re-checked here; nothing
 * from the browser body is used. The caller has checked the action, the session and that the actor is the owner.
 */
export async function confirmCapability(
  ctx: Ctx, sessionId: number, stored: CapabilityPending | null, approve: Approve = approveAsOwner,
): Promise<CapabilityConfirm> {
  if (!stored || stored.action !== 'request_capability') throw invalid('Không có yêu cầu cấp năng lực nào đang chờ duyệt trong cuộc trò chuyện này.');
  const checked = await check(ctx, {
    project_id: stored.project_id, missing: stored.missing, why: stored.why, blocked_request_id: stored.blocked_request_id,
    widens_access: stored.risky,
  });
  if (!checked.ok) throw invalid(checked.reply);
  if ((await filedToday(ctx)) >= CAPABILITY_LIMITS.perDay) {
    logDecision(ctx, sessionId, 'limit', checked.value.risky, null);
    throw new AppError(429, 'CHAT_CAPABILITY_LIMIT', LIMIT_TEXT);
  }
  const out = await file(ctx, sessionId, checked.value, checked.priority, checked.value.risky, approve);
  const at = nowIso();
  await ctx.env.DB.batch([
    ctx.env.DB.prepare("UPDATE chat_sessions SET pending = '', updated_at = ? WHERE id = ?").bind(at, sessionId),
    ctx.env.DB.prepare("INSERT INTO chat_turns (session_id, user_email, outcome, model, cost_usd, created_at) VALUES (?, ?, ?, '', 0, ?)")
      .bind(sessionId, ctx.actor.id, `capability_${out.outcome}`, at),
  ]);
  return { request: await getRequest(ctx, out.view.request_id as number), capability: out.view, reply: out.reply }; // filed or duplicate: an id is set
}
