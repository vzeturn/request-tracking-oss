import { testEmailDomain } from '../deployment';
import { AppError, forbidden, invalid, nowIso, type Env } from '../env';
import type { Ctx } from './context';
import { isLibraryAdmin, requireStepUp } from './stepup';

/**
 * "Cắt phiên" (ADR 0040): an organisation admin, or the owner, signs a person out of every Cloudflare Access app at
 * once — every platform console — e.g. when a device is lost. Same guard as the library's account actions:
 * reason, fresh step-up, rate limit shared with them, audited in library_actions before the call. The next visit needs
 * the e-mail code and Touch ID again. The hub holds an API token that can only revoke sessions.
 */

/** Audit marker for this action in library_actions (it is not tied to one project). */
export const ACCESS_PROJECT = 'access';
export const REVOKE_ACTION = 'revoke_sessions';
const ACTIONS_PER_HOUR = 20;
const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

export interface SessionPerson { email: string; name: string; org: string; org_name: string; last_cut_at: string }

/** Revokes every Access session of `email`; throws when Cloudflare refuses. */
export type AccessRevoker = (env: Env, email: string) => Promise<void>;

export const httpAccessRevoker: AccessRevoker = async (env, email) => {
  if (!env.ACCESS_REVOKE_TOKEN || !env.CF_ACCOUNT_ID) {
    throw new AppError(503, 'NOT_CONFIGURED', 'Hub chưa được cấp quyền cắt phiên Cloudflare Access.');
  }
  const response = await fetch(`https://api.cloudflare.com/client/v4/accounts/${env.CF_ACCOUNT_ID}/access/organizations/revoke_user`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${env.ACCESS_REVOKE_TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ email }),
  });
  const data = (await response.json().catch(() => ({}))) as { success?: boolean; errors?: Array<{ code?: number; message?: string }> };
  if (!response.ok || data.success !== true) {
    const first = data.errors?.[0];
    console.error(JSON.stringify({ event: 'access_revoke_failed', status: response.status, code: first?.code, message: first?.message }));
    throw new AppError(502, 'ACCESS_REFUSED', 'Cloudflare Access từ chối cắt phiên. Đã ghi nhật ký; thử lại sau ít phút.');
  }
};

export async function assertAdmin(ctx: Ctx): Promise<void> {
  if (!(await isLibraryAdmin(ctx))) throw forbidden('Chỉ quản trị viên của tổ chức mới cắt phiên được.');
}

/** The people the viewer may sign out: their organisation's active users; the owner sees every organisation. */
export async function listSessionPeople(ctx: Ctx): Promise<SessionPerson[]> {
  await assertAdmin(ctx);
  const owner = ctx.actor.kind === 'owner';
  const { results } = await ctx.env.DB.prepare(
    `SELECT u.email, u.name, u.org, COALESCE(o.name, u.org) AS org_name,
       COALESCE((SELECT MAX(created_at) FROM library_actions a WHERE a.project_id = ? AND a.action = ? AND a.account_id = u.email AND a.result = 'ok'), '') AS last_cut_at
     FROM users u LEFT JOIN orgs o ON o.id = u.org
     WHERE u.active = 1 AND u.email NOT LIKE ? ${owner ? '' : 'AND u.org = ?'}
     ORDER BY u.org, u.name`,
  ).bind(ACCESS_PROJECT, REVOKE_ACTION, `%@${testEmailDomain(ctx.env)}`, ...(owner ? [] : [ctx.actor.org])).all<SessionPerson>();
  return results;
}

/** Which organisation the target belongs to, enforcing that a partner admin only reaches their own. */
export async function targetOrg(ctx: Ctx, email: string): Promise<string> {
  const row = await ctx.env.DB.prepare('SELECT org FROM users WHERE email = ?').bind(email).first<{ org: string }>();
  if (ctx.actor.kind === 'owner') return row?.org ?? '';
  if (!row || row.org !== ctx.actor.org) throw forbidden('Chỉ cắt phiên được cho người thuộc tổ chức của bạn.');
  return row.org;
}

export async function revokeSessions(
  ctx: Ctx, sessionId: number | null, input: { email?: unknown; reason?: unknown }, ip: string, revoke: AccessRevoker = httpAccessRevoker,
): Promise<{ ok: true; audit_id: number }> {
  await assertAdmin(ctx);
  const email = typeof input.email === 'string' ? input.email.trim().toLowerCase().slice(0, 200) : '';
  if (!EMAIL_RE.test(email)) throw invalid('E-mail không hợp lệ.', { email: 'Nhập e-mail của người cần cắt phiên.' });
  const reason = typeof input.reason === 'string' ? input.reason.trim().slice(0, 500) : '';
  if (reason.length < 5) throw invalid('Cần nêu lý do (ít nhất 5 ký tự).', { reason: 'Nêu lý do.' });
  const org = await targetOrg(ctx, email);
  await requireStepUp(ctx, sessionId);
  const db = ctx.env.DB;
  const since = new Date(Date.now() - 3600_000).toISOString();
  const used = await db.prepare('SELECT COUNT(*) AS n FROM library_actions WHERE actor = ? AND created_at > ?').bind(ctx.actor.id, since).first<{ n: number }>();
  if ((used?.n ?? 0) >= ACTIONS_PER_HOUR) throw new AppError(429, 'RATE_LIMITED', `Tối đa ${ACTIONS_PER_HOUR} thao tác quản trị mỗi giờ. Thử lại sau.`);
  const audit = await db.prepare(
    `INSERT INTO library_actions (actor, org, project_id, scope, tenant_id, account_id, action, reason, result, ip, created_at)
     VALUES (?, ?, ?, 'platform', '', ?, ?, ?, 'pending', ?, ?) RETURNING id`,
  ).bind(ctx.actor.id, org, ACCESS_PROJECT, email, REVOKE_ACTION, reason, ip.slice(0, 64), nowIso()).first<{ id: number }>();
  const auditId = audit!.id;
  const settle = (result: string, code = '') => db.prepare('UPDATE library_actions SET result = ?, error_code = ? WHERE id = ?').bind(result, code, auditId).run();
  try {
    await revoke(ctx.env, email);
  } catch (error) {
    await settle('failed', error instanceof AppError ? error.code : 'INTERNAL');
    throw error;
  }
  await settle('ok');
  console.info(JSON.stringify({ event: 'access_sessions_revoked', audit: auditId, actor: ctx.actor.id, target: email }));
  return { ok: true, audit_id: auditId };
}
