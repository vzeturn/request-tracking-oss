import { AppError, invalid, nowIso } from '../env';
import type { Ctx } from './context';
import { ACCESS_PROJECT, assertAdmin, targetOrg } from './accessSessions';
import { consolesOf, type AccessConsole } from './accessPeople';
import { LINK_HOURS, createDeviceLink } from '../sessions';
import { requireStepUp } from './stepup';

/**
 * "Lấy link tin cậy" (RT-0255, ADR 0047): an organisation admin, or the owner, makes a one-time hub device link for a
 * person. Opened on a device it gives that device a one-year hub session and lands on /consoles; the consoles' Access
 * apps sign in through the hub (OIDC), so the device opens every console it is allowed without an e-mail code. The link
 * is a bearer secret: fresh step-up, rate limit shared with the other admin actions, audit row before it is shown.
 */

export const TRUST_ACTION = 'trust_link';
const ACTIONS_PER_HOUR = 20;
const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

export interface TrustLink { url: string; expires_hours: number; consoles: AccessConsole[]; audit_id: number }

export async function makeTrustLink(ctx: Ctx, sessionId: number | null, input: { email?: unknown }, ip: string): Promise<TrustLink> {
  await assertAdmin(ctx);
  const email = typeof input.email === 'string' ? input.email.trim().toLowerCase().slice(0, 200) : '';
  if (!EMAIL_RE.test(email)) throw invalid('E-mail không hợp lệ.', { email: 'Chọn người cần link tin cậy.' });
  const org = await targetOrg(ctx, email);
  const user = await ctx.env.DB.prepare('SELECT active FROM users WHERE email = ?').bind(email).first<{ active: number }>();
  if (!user || user.active !== 1) throw invalid('Người này chưa có tài khoản đang hoạt động trên hub.', { email: 'Chưa có tài khoản.' });
  await requireStepUp(ctx, sessionId);
  const db = ctx.env.DB;
  const since = new Date(Date.now() - 3600_000).toISOString();
  const used = await db.prepare('SELECT COUNT(*) AS n FROM library_actions WHERE actor = ? AND created_at > ?').bind(ctx.actor.id, since).first<{ n: number }>();
  if ((used?.n ?? 0) >= ACTIONS_PER_HOUR) throw new AppError(429, 'RATE_LIMITED', `Tối đa ${ACTIONS_PER_HOUR} thao tác quản trị mỗi giờ. Thử lại sau.`);
  const audit = await db.prepare(
    `INSERT INTO library_actions (actor, org, project_id, scope, tenant_id, account_id, action, reason, result, ip, created_at)
     VALUES (?, ?, ?, 'platform', '', ?, ?, ?, 'ok', ?, ?) RETURNING id`,
  ).bind(ctx.actor.id, org, ACCESS_PROJECT, email, TRUST_ACTION, 'Cấp link tin cậy thiết bị', ip.slice(0, 64), nowIso()).first<{ id: number }>();
  const code = await createDeviceLink(ctx.env, email, `Link tin cậy · ${ctx.actor.id}`.slice(0, 80), '/consoles');
  console.info(JSON.stringify({ event: 'trust_link_made', audit: audit!.id, actor: ctx.actor.id, target: email }));
  return { url: `${ctx.env.PUBLIC_URL}/device/${code}`, expires_hours: LINK_HOURS, consoles: await consolesOf(ctx.env, email), audit_id: audit!.id };
}
