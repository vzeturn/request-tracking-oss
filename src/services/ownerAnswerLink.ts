import { AppError, invalid, safeEqual, type Env } from '../env';
import { requestCode } from '../shared';
import { signText } from './fileLinks';
import { getSetting } from './settings';

/**
 * One-tap owner answer links (F3, RT-1537). A link answers exactly one open owner decision (decision_asks row) with one
 * of its options, from a phone, without signing in: the signature is the authorisation. Token security is the risk
 * floor, so a link is
 *  - signed: HMAC-SHA-256 with the hub's link secret (FILE_LINK_SECRET) over request, ask and expiry, domain-separated;
 *  - short-lived: default 24 h, at most 7 days;
 *  - single-use: it names one ask; once that ask is answered or replaced, the link is refused and nothing changes;
 *  - off unless runtime setting `orca_f3_enabled` = {"enabled": true, "until": "<ISO>"} holds a future `until`.
 * The token never goes into a log line.
 */

export const F3_SETTING = 'orca_f3_enabled';
export const DEFAULT_TTL_MINUTES = 24 * 60;
export const MAX_TTL_MINUTES = 7 * 24 * 60;
const TOKEN = /^(\d{1,12})\.(\d{1,12})\.(\d{1,12})\.([A-Za-z0-9_-]{24})$/;

/** The answer page's view of one open ask: what the owner is asked and the options to tap. */
export interface AnswerLinkView {
  request_id: number; code: string; ask_id: number; header: string; question: string;
  options: string[]; multi_select: boolean; expires_at: string;
}

/** The flag: on only while its `until` is a future instant; empty, unreadable or past = off (default off). */
export async function f3Enabled(env: Env, now: number = Date.now()): Promise<boolean> {
  const raw = await getSetting(env, F3_SETTING);
  if (!raw) return false;
  try {
    const value = JSON.parse(raw) as { enabled?: unknown; until?: unknown } | null;
    const until = typeof value?.until === 'string' ? Date.parse(value.until) : Number.NaN;
    return value?.enabled === true && Number.isFinite(until) && until > now;
  } catch (error) {
    console.warn(JSON.stringify({ event: 'orca_f3_setting_unreadable', error: String(error) }));
    return false;
  }
}

const message = (requestId: number, askId: number, expires: number): string => `owner_answer:${requestId}:${askId}:${expires}`;

const featureOff = (): AppError => new AppError(404, 'FEATURE_OFF', 'Link trả lời một chạm đang tắt. Mở yêu cầu trên web để trả lời.');
const invalidLink = (): AppError => new AppError(404, 'LINK_INVALID', 'Link trả lời không hợp lệ. Mở yêu cầu trên web để trả lời.');
const usedLink = (): AppError => new AppError(410, 'LINK_USED', 'Câu hỏi này đã được trả lời hoặc đã thay bằng câu hỏi mới. Mỗi link chỉ dùng một lần.');

function secretOf(env: Env): string {
  if (!env.FILE_LINK_SECRET) throw new AppError(503, 'UNAVAILABLE', 'Link trả lời chưa dùng được: FILE_LINK_SECRET chưa đặt.');
  return env.FILE_LINK_SECRET;
}

interface OpenAsk { id: number; request_id: number; ask: string }

async function openAskOf(env: Env, requestId: number): Promise<OpenAsk | null> {
  return env.DB.prepare("SELECT id, request_id, ask FROM decision_asks WHERE request_id = ? AND status = 'open' ORDER BY id DESC LIMIT 1")
    .bind(requestId).first<OpenAsk>();
}

/** A signed link answering the request's open owner decision, valid for ttlMinutes (1 minute to 7 days). */
export async function createAnswerLink(env: Env, requestId: number, ttlMinutes: number, now: number = Date.now()): Promise<string> {
  if (!(await f3Enabled(env, now))) throw featureOff();
  if (!Number.isInteger(ttlMinutes) || ttlMinutes < 1 || ttlMinutes > MAX_TTL_MINUTES) {
    throw invalid(`Thời hạn link từ 1 đến ${MAX_TTL_MINUTES} phút.`, { ttl_minutes: 'Ngoài khoảng cho phép.' });
  }
  const ask = await openAskOf(env, requestId);
  if (!ask) throw new AppError(404, 'NOT_FOUND', 'Yêu cầu không có câu hỏi nào đang chờ chủ dự án trả lời.');
  const expires = Math.floor(now / 1000) + ttlMinutes * 60;
  const sig = await signText(secretOf(env), message(requestId, ask.id, expires));
  return `${env.PUBLIC_URL}/a/${requestId}.${ask.id}.${expires}.${sig}`;
}

/**
 * The link for an owner alert's push, or '' when the feature is off or the request waits on no open decision.
 * A failure to build it is logged and the caller falls back to the request page: an alert never fails on its link.
 */
export async function answerLinkFor(env: Env, requestId: number, now: number = Date.now()): Promise<string> {
  try {
    if (!(await f3Enabled(env, now)) || !env.FILE_LINK_SECRET || !(await openAskOf(env, requestId))) return '';
    return await createAnswerLink(env, requestId, DEFAULT_TTL_MINUTES, now);
  } catch (error) {
    console.error(JSON.stringify({ event: 'owner_answer_link_failed', request: requestCode(requestId), error: String(error) }));
    return '';
  }
}

/**
 * Checks a token and returns its open ask. Order: flag, shape, signature (so a forged token learns nothing about expiry
 * or state), expiry, then the ask must still be open and belong to the signed request. Reads only; changes nothing.
 */
export async function readAnswerLink(env: Env, token: string, now: number = Date.now()): Promise<AnswerLinkView> {
  if (!(await f3Enabled(env, now))) throw featureOff();
  const match = TOKEN.exec(token);
  if (!match) throw invalidLink();
  const [requestId, askId, expires, sig] = [Number(match[1]), Number(match[2]), Number(match[3]), match[4]!];
  if (!safeEqual(sig, await signText(secretOf(env), message(requestId, askId, expires)))) throw invalidLink();
  if (expires * 1000 <= now) throw new AppError(410, 'LINK_EXPIRED', 'Link trả lời đã hết hạn. Mở yêu cầu trên web để trả lời.');
  const row = await env.DB.prepare('SELECT id, request_id, status, ask FROM decision_asks WHERE id = ?').bind(askId)
    .first<{ id: number; request_id: number; status: string; ask: string }>();
  if (!row || Number(row.request_id) !== requestId) throw invalidLink();
  if (row.status !== 'open') throw usedLink();
  const ask = JSON.parse(row.ask) as { header?: string; question?: string; options?: Array<{ label?: string }>; multiSelect?: boolean };
  return {
    request_id: requestId, code: requestCode(requestId), ask_id: askId, header: ask.header ?? '', question: ask.question ?? '',
    options: (ask.options ?? []).map((option) => String(option.label ?? '')), multi_select: ask.multiSelect === true,
    expires_at: new Date(expires * 1000).toISOString(),
  };
}
