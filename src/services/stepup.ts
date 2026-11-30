import { AppError, forbidden, invalid, nowIso, type Env } from '../env';
import type { Ctx } from './context';

/**
 * Step-up for sensitive library actions (ADR 0039): proof made in the last 5 minutes, bound to the session that made
 * it, by passkey (stepupPasskey.ts) or by a 6-digit code sent to the user's own mailbox (10 minutes, 5 tries, stored
 * hashed with a per-code salt). The code itself is never logged.
 */

export const STEP_UP_MS = 5 * 60_000;
const CODE_MS = 10 * 60_000;
const CODE_TRIES = 5;
const CODES_PER_HOUR = 5;

export type StepUpMethod = 'passkey' | 'email_code';

export interface StepUpState { fresh: boolean; until: string | null; method: string; passkeys: number; email_code: boolean }

const hex = (bytes: ArrayBuffer | Uint8Array): string =>
  [...(bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes))].map((b) => b.toString(16).padStart(2, '0')).join('');

async function sha256(text: string): Promise<string> {
  return hex(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)));
}

const noSession = () =>
  new AppError(403, 'STEP_UP_SESSION', 'Xác minh lại chỉ làm được trong một phiên đăng nhập bằng trình duyệt. Hãy đăng nhập lại.');

/** The session id the step-up is bound to; a request without a real session (dev header, API key) has none. */
export function requireSession(sessionId: number | null): number {
  if (!sessionId) throw noSession();
  return sessionId;
}

/** Only people who may run a sensitive action ever step up: the owner and organisation admins. */
export async function isLibraryAdmin(ctx: Ctx): Promise<boolean> {
  if (ctx.actor.kind === 'owner') return true;
  if (ctx.actor.kind !== 'partner' || ctx.actor.source !== 'web') return false;
  const row = await ctx.env.DB.prepare('SELECT org_admin FROM users WHERE email = ? AND active = 1')
    .bind(ctx.actor.id).first<{ org_admin: number }>();
  return row?.org_admin === 1;
}

async function assertAdmin(ctx: Ctx): Promise<void> {
  if (!(await isLibraryAdmin(ctx))) throw forbidden('Chỉ quản trị viên của tổ chức mới cần xác minh lại.');
}

export async function markStepUp(env: Env, sessionId: number, email: string, method: StepUpMethod): Promise<string> {
  const at = nowIso();
  const done = await env.DB.prepare('UPDATE sessions SET stepup_at = ?, stepup_method = ? WHERE id = ? AND email = ? AND revoked_at IS NULL')
    .bind(at, method, sessionId, email).run();
  if (!done.meta.changes) throw noSession();
  console.info(JSON.stringify({ event: 'stepup_done', email, method, session: sessionId }));
  return at;
}

export async function stepUpState(ctx: Ctx, sessionId: number | null): Promise<StepUpState> {
  const passkeys = await ctx.env.DB.prepare('SELECT COUNT(*) AS n FROM stepup_passkeys WHERE email = ?').bind(ctx.actor.id).first<{ n: number }>();
  const row = sessionId
    ? await ctx.env.DB.prepare('SELECT stepup_at, stepup_method FROM sessions WHERE id = ? AND email = ? AND revoked_at IS NULL')
      .bind(sessionId, ctx.actor.id).first<{ stepup_at: string; stepup_method: string }>()
    : null;
  const at = row?.stepup_at ? Date.parse(row.stepup_at) : NaN;
  const fresh = Number.isFinite(at) && Date.now() - at < STEP_UP_MS;
  return {
    fresh, until: fresh ? new Date(at + STEP_UP_MS).toISOString() : null, method: fresh ? row!.stepup_method : '',
    passkeys: passkeys?.n ?? 0, email_code: Boolean(ctx.env.EMAIL && ctx.env.EMAIL_FROM),
  };
}

/** Throws 403 STEP_UP unless this session stepped up in the last 5 minutes. */
export async function requireStepUp(ctx: Ctx, sessionId: number | null): Promise<void> {
  const state = await stepUpState(ctx, sessionId);
  if (!state.fresh) {
    throw new AppError(403, 'STEP_UP', 'Thao tác này cần xác minh lại danh tính (khoá truy cập hoặc mã gửi qua e-mail) trong 5 phút gần nhất.');
  }
}

function sixDigits(): string {
  const [value] = crypto.getRandomValues(new Uint32Array(1));
  return String(value! % 1_000_000).padStart(6, '0');
}

/** E-mails a fresh 6-digit code to the signed-in user's own address. */
export async function sendStepUpCode(ctx: Ctx, sessionId: number | null): Promise<{ sent: true; expires_at: string }> {
  await assertAdmin(ctx);
  const session = requireSession(sessionId);
  const { env } = ctx;
  if (!env.EMAIL || !env.EMAIL_FROM) throw new AppError(503, 'EMAIL_UNAVAILABLE', 'Hệ thống chưa gửi được e-mail. Hãy dùng khoá truy cập.');
  const since = new Date(Date.now() - 3600_000).toISOString();
  const recent = await env.DB.prepare('SELECT COUNT(*) AS n FROM stepup_codes WHERE email = ? AND created_at > ?')
    .bind(ctx.actor.id, since).first<{ n: number }>();
  if ((recent?.n ?? 0) >= CODES_PER_HOUR) throw new AppError(429, 'RATE_LIMITED', 'Đã gửi quá nhiều mã trong một giờ. Thử lại sau.');
  const code = sixDigits();
  const salt = hex(crypto.getRandomValues(new Uint8Array(16)));
  const now = Date.now();
  const expires = new Date(now + CODE_MS).toISOString();
  // A new code replaces older ones of this session.
  await env.DB.batch([
    env.DB.prepare("UPDATE stepup_codes SET used_at = ? WHERE session_id = ? AND used_at = ''").bind(new Date(now).toISOString(), session),
    env.DB.prepare('INSERT INTO stepup_codes (session_id, email, salt, code_hash, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .bind(session, ctx.actor.id, salt, await sha256(`${salt}:${code}`), expires, new Date(now).toISOString()),
  ]);
  const text = `Mã xác minh của bạn: ${code}\n\nMã dùng một lần, hết hạn sau 10 phút, để xác nhận một thao tác quản trị tài khoản trong Thư viện dự án.\nNếu bạn không yêu cầu mã này, hãy báo ngay cho chủ dự án.`;
  try {
    await env.EMAIL.send({
      from: { email: env.EMAIL_FROM, name: 'Request Tracking' }, to: ctx.actor.id, subject: 'Mã xác minh thao tác quản trị',
      text, html: `<p>Mã xác minh của bạn:</p><p style="font-size:24px;font-weight:700;letter-spacing:4px">${code}</p><p>Mã dùng một lần, hết hạn sau 10 phút, để xác nhận một thao tác quản trị tài khoản trong Thư viện dự án.</p><p>Nếu bạn không yêu cầu mã này, hãy báo ngay cho chủ dự án.</p>`,
    });
  } catch (error) {
    console.error(JSON.stringify({ event: 'stepup_code_mail_failed', email: ctx.actor.id, error: String(error) }));
    throw new AppError(502, 'EMAIL_FAILED', 'Không gửi được e-mail chứa mã. Thử lại hoặc dùng khoá truy cập.');
  }
  console.info(JSON.stringify({ event: 'stepup_code_sent', email: ctx.actor.id, session }));
  return { sent: true, expires_at: expires };
}

/** Checks the code of this session; five wrong tries spend it. */
export async function verifyStepUpCode(ctx: Ctx, sessionId: number | null, raw: unknown): Promise<StepUpState> {
  await assertAdmin(ctx);
  const session = requireSession(sessionId);
  const code = typeof raw === 'string' ? raw.trim() : '';
  if (!/^\d{6}$/.test(code)) throw invalid('Mã gồm 6 chữ số.', { code: 'Nhập 6 chữ số.' });
  const { env } = ctx;
  const now = nowIso();
  const row = await env.DB.prepare(
    `SELECT id, salt, code_hash, tries FROM stepup_codes WHERE session_id = ? AND email = ? AND used_at = '' AND expires_at > ?
     ORDER BY id DESC LIMIT 1`,
  ).bind(session, ctx.actor.id, now).first<{ id: number; salt: string; code_hash: string; tries: number }>();
  if (!row || row.tries >= CODE_TRIES) throw new AppError(400, 'CODE_EXPIRED', 'Mã đã hết hạn hoặc đã dùng hết số lần thử. Hãy gửi mã mới.');
  if ((await sha256(`${row.salt}:${code}`)) !== row.code_hash) {
    const tries = row.tries + 1;
    await env.DB.prepare(`UPDATE stepup_codes SET tries = ?${tries >= CODE_TRIES ? ', used_at = ?' : ''} WHERE id = ?`)
      .bind(...(tries >= CODE_TRIES ? [tries, now, row.id] : [tries, row.id])).run();
    console.warn(JSON.stringify({ event: 'stepup_code_wrong', email: ctx.actor.id, tries }));
    throw invalid(tries >= CODE_TRIES ? 'Sai mã quá 5 lần. Hãy gửi mã mới.' : `Mã không đúng. Còn ${CODE_TRIES - tries} lần thử.`, { code: 'Mã không đúng.' });
  }
  const spent = await env.DB.prepare("UPDATE stepup_codes SET used_at = ? WHERE id = ? AND used_at = ''").bind(now, row.id).run();
  if (!spent.meta.changes) throw new AppError(400, 'CODE_EXPIRED', 'Mã đã được dùng. Hãy gửi mã mới.');
  await markStepUp(env, session, ctx.actor.id, 'email_code');
  return stepUpState(ctx, session);
}
