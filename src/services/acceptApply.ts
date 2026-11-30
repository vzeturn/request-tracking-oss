import { csv, type Env } from '../env';
import { AI_PASS_EVENT } from '../shared';
import type { AcceptVerdict } from '../ai/acceptCheck';
import { ACCEPTOR, systemCtx } from './aiLoop';
import { eventStmt } from './context';
import { notify } from './notify';
import { VERDICT_TEXT, linesFor, missingOf, type Route } from './acceptVerdict';
import { partnerCheckHolds } from './siteCheck';
import { OPEN_TASKS_HOLD_EVENT, openTasksBlock } from './openTasks';
import { act, setWaiting } from './workflow';

/**
 * What an AI acceptance verdict does to the request (ADR 0029, RT-0176). All met: an owner's own request is accepted,
 * a partner's gets the shortened auto-accept window. Something missing goes to whoever can provide it: the team (sent
 * back, twice at most, then the owner), the owner (the delivery waits for them) or the requester (asked to confirm,
 * the delivery stays as it is).
 */

export const PASS_EVENT = AI_PASS_EVENT;
export const SENDBACK_EVENT = 'ai_accept_sendback';
export const PARTNER_CONFIRM_EVENT = 'ai_accept_partner_confirm';
export const OWNER_HOLD_EVENT = 'ai_accept_owner_hold';
/** RT-1419: all met, but a partner_check still waits for a person, so the AI does not accept in their place. */
export const PARTNER_CHECK_HOLD_EVENT = 'ai_accept_partner_check_hold';
const MAX_SENDBACKS = 2;

type Row = Record<string, unknown>;

const clip = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max)}…` : text);

/** The owner's real choices once the team has tried twice. */
export const SENDBACK_OPTIONS = ['Nghiệm thu với bằng chứng hiện có', 'Cho nhóm làm bổ sung thêm một lần', 'Bổ sung năng lực kiểm tra cho AI hub'];

export const isOwnerRequest = (env: Env, request: Row): boolean =>
  request.requester_email === 'owner-direct' || csv(env.OWNER_EMAILS).includes(String(request.requester_email));

/**
 * Only the owner can provide what is missing: the delivery stays delivered (so the owner can still accept it) and waits
 * on the owner, which also stops the auto-accept clock and further checks until the owner acts.
 */
async function holdForOwner(env: Env, id: number, lines: string, pending: Promise<unknown>[]): Promise<void> {
  const ctx = systemCtx(env, ACCEPTOR, pending);
  const at = new Date().toISOString();
  const note = clip(`AI kiểm tra nghiệm thu: phần còn thiếu chỉ chủ dự án xác nhận được. Nhờ chủ dự án kiểm tra rồi nghiệm thu hoặc mở lại:\n${lines}`, 1990);
  await env.DB.batch([
    env.DB.prepare("UPDATE requests SET waiting_on = 'owner', waiting_note = ?, waiting_until = '', waiting_options = '', updated_at = ? WHERE id = ? AND status = 'delivered'")
      .bind(note, at, id),
    eventStmt(ctx, id, OWNER_HOLD_EVENT, note, at),
  ]);
  notify(ctx, id, `${ACCEPTOR.name}: chờ chủ dự án xác nhận`, note, { internal: true, callOwner: true });
}

export async function applyVerdict(env: Env, request: Row, verdict: AcceptVerdict, route: Route, pending: Promise<unknown>[]): Promise<string> {
  const id = request.id as number;
  const ctx = systemCtx(env, ACCEPTOR, pending);
  const at = new Date().toISOString();
  if (route === 'pass') {
    // RT-1525: all criteria met, but a task is still open: never accepted (nor its waiting time shortened) by the AI.
    const tasks = await openTasksBlock(env, id);
    if (tasks) {
      await eventStmt(ctx, id, OPEN_TASKS_HOLD_EVENT, clip(`AI kiểm tra nghiệm thu: đạt; ${tasks} Chờ người nghiệm thu.`, 1000), at).run();
      return 'open_tasks_hold';
    }
    if (await partnerCheckHolds(env, request.partner_check)) {
      await eventStmt(ctx, id, PARTNER_CHECK_HOLD_EVENT, 'AI kiểm tra nghiệm thu: đạt; còn phần cần người kiểm tra (partner_check), chờ người đó xác nhận rồi mới nghiệm thu', at).run();
      return 'partner_check_hold';
    }
    if (isOwnerRequest(env, request)) {
      await act(ctx, id, 'accept', { note: 'Trợ lý AI đã kiểm tra từng tiêu chí và thấy đạt, nghiệm thu thay chủ dự án.' });
      return 'accepted';
    }
    // The partner keeps the right to accept; only the silent waiting time is shortened (autoAccept reads this event).
    await eventStmt(ctx, id, PASS_EVENT, 'AI kiểm tra nghiệm thu: đạt; tự nghiệm thu sớm hơn nếu không có phản hồi', at).run();
    return 'pass_noted';
  }
  const lines = linesFor(verdict, route).join('\n');
  if (route === 'partner') {
    // Stays delivered with the usual waiting time: the request comment already asks the requester to confirm.
    await eventStmt(ctx, id, PARTNER_CONFIRM_EVENT, clip(`AI kiểm tra nghiệm thu: chờ người gửi xác nhận\n${lines}`, 1990), at).run();
    return 'partner_confirm';
  }
  if (route === 'owner') {
    await holdForOwner(env, id, lines, pending);
    return 'owner_hold';
  }
  const sent = await env.DB.prepare('SELECT COUNT(*) AS n FROM events WHERE request_id = ? AND kind = ?')
    .bind(id, SENDBACK_EVENT).first<{ n: number }>();
  const note = `Trợ lý AI kiểm tra nghiệm thu: ${VERDICT_TEXT[verdict.overall].toLowerCase()}. Gửi lại nhóm làm để bổ sung:\n${lines}`;
  await act(ctx, id, 'reopen', { note: clip(note, 4900) });
  if ((sent?.n ?? 0) < MAX_SENDBACKS) {
    await eventStmt(ctx, id, SENDBACK_EVENT, `Lần ${(sent?.n ?? 0) + 1}/${MAX_SENDBACKS}`, at).run();
    return 'sent_back';
  }
  const missing = missingOf(verdict);
  if (missing.length > 0 && missing.every((c) => c.provider === 'partner')) {
    // Only the requester can close the gap: asking the owner would park the request with nobody able to act.
    await setWaiting(ctx, id, {
      waiting_on: 'partner',
      note: clip(`AI kiểm tra nghiệm thu đã gửi lại ${MAX_SENDBACKS} lần; phần còn thiếu chỉ người gửi cung cấp được. Nhờ người gửi bổ sung:\n${linesFor(verdict, 'partner').join('\n')}`, 1990),
    });
    return 'to_partner';
  }
  await setWaiting(ctx, id, {
    waiting_on: 'owner',
    note: clip(`AI kiểm tra nghiệm thu đã gửi lại ${MAX_SENDBACKS} lần mà vẫn chưa đạt. Chủ dự án chọn cách đi tiếp. Còn thiếu:\n${lines}`, 1990),
    options: SENDBACK_OPTIONS,
  });
  return 'to_owner';
}
