import { AppError, forbidden, invalid, nowIso } from '../env';
import { scopedOrg, type Ctx } from './context';
import { redact } from './evidence';
import { ACCOUNT_ACTIONS, LIBRARY_TOOLS, libraryChannel, scopeOf, visibleProject, type AccountAction } from './library';
import { httpLibraryClient, type LibraryClient } from './libraryClient';
import { isLibraryAdmin, requireStepUp } from './stepup';

/**
 * Sensitive account actions through a project's ops channel (ADR 0039): organisation admins (owner always) after a
 * fresh step-up, 20 per user per hour, each one audited before the call. A temporary password goes from the project to
 * the browser once and is never written anywhere: not to D1, logs, the timeline or Discord.
 */

export const ACTIONS_PER_HOUR = 20;
const REASON_MIN = 5;
const REASON_MAX = 500;

export interface ActionInput {
  scope?: unknown; tenant_id?: unknown; account_id?: unknown; action?: unknown; login?: unknown;
  display_name?: unknown; email?: unknown; role?: unknown; reason?: unknown;
}

export interface ActionResult {
  ok: boolean; code?: string; account_id?: string; temp_password?: string; must_change?: boolean; sessions_revoked?: boolean; audit_id: number;
}

const text = (value: unknown, max: number): string => (typeof value === 'string' ? value.trim().slice(0, max) : '');

function parseInput(input: ActionInput) {
  const action = String(input.action ?? '') as AccountAction;
  if (!(ACCOUNT_ACTIONS as readonly string[]).includes(action)) throw invalid('Thao tác không hợp lệ.', { action: 'Chọn thao tác.' });
  const where = scopeOf(input.scope, input.tenant_id);
  const reason = text(input.reason, REASON_MAX);
  if (reason.length < REASON_MIN) throw invalid(`Cần nêu lý do (ít nhất ${REASON_MIN} ký tự).`, { reason: 'Nêu lý do.' });
  const accountId = text(input.account_id, 200);
  const args: Record<string, unknown> = { scope: where.scope, action, reason };
  if (where.tenant_id) args.tenant_id = where.tenant_id;
  if (action === 'create') {
    const login = text(input.login, 100);
    if (!/^[A-Za-z0-9_.@+-]{2,100}$/.test(login)) throw invalid('Tên đăng nhập 2–100 ký tự, không dấu cách.', { login: 'Tên đăng nhập không hợp lệ.' });
    args.login = login;
    const display = text(input.display_name, 100);
    if (display) args.display_name = display;
    const email = text(input.email, 200).toLowerCase();
    if (email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw invalid('E-mail không hợp lệ.', { email: 'E-mail không hợp lệ.' });
    if (email) args.email = email;
    const role = text(input.role, 60);
    if (role) args.role = role;
  } else {
    if (!accountId) throw invalid('Chọn tài khoản.', { account_id: 'Chọn tài khoản.' });
    args.account_id = accountId;
  }
  return { action, ...where, reason, accountId, args };
}

/** Who may act on this project: the owner, or an admin of the project's own organisation. Never the hub's AI. */
export async function assertCanAct(ctx: Ctx, projectOrg: string): Promise<void> {
  if (ctx.actor.kind === 'owner') return;
  if (ctx.actor.kind !== 'partner' || ctx.actor.org !== projectOrg || !(await isLibraryAdmin(ctx))) {
    throw forbidden('Chỉ quản trị viên của tổ chức mới làm được thao tác này.');
  }
}

export async function runAccountAction(
  ctx: Ctx, projectId: string, sessionId: number | null, input: ActionInput, ip: string, client: LibraryClient = httpLibraryClient,
): Promise<ActionResult> {
  const project = await visibleProject(ctx, projectId);
  await assertCanAct(ctx, project.org);
  const parsed = parseInput(input);
  const channel = await libraryChannel(ctx, projectId, 'action');
  await requireStepUp(ctx, sessionId);
  const db = ctx.env.DB;
  const since = new Date(Date.now() - 3600_000).toISOString();
  const used = await db.prepare("SELECT COUNT(*) AS n FROM library_actions WHERE actor = ? AND created_at > ? AND action NOT LIKE 'onboarding_%'").bind(ctx.actor.id, since).first<{ n: number }>();
  if ((used?.n ?? 0) >= ACTIONS_PER_HOUR) {
    throw new AppError(429, 'RATE_LIMITED', `Tối đa ${ACTIONS_PER_HOUR} thao tác quản trị mỗi giờ. Thử lại sau.`);
  }
  // Audited before the call, so a run that dies half-way still leaves its trail.
  const audit = await db.prepare(
    `INSERT INTO library_actions (actor, org, project_id, scope, tenant_id, account_id, action, reason, result, ip, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?) RETURNING id`,
  ).bind(ctx.actor.id, project.org, projectId, parsed.scope, parsed.tenant_id, parsed.accountId, parsed.action, parsed.reason, ip.slice(0, 64), nowIso())
    .first<{ id: number }>();
  const auditId = audit!.id;
  const settle = (result: string, errorCode = '', accountId = parsed.accountId) => db.prepare(
    'UPDATE library_actions SET result = ?, error_code = ?, account_id = ? WHERE id = ?',
  ).bind(result, errorCode.slice(0, 60), accountId.slice(0, 200), auditId).run();
  let raw: Record<string, unknown>;
  try {
    raw = await client.call(channel, LIBRARY_TOOLS.action, { ...parsed.args, actor: ctx.actor.id });
  } catch (error) {
    const code = error instanceof AppError ? error.code : 'INTERNAL';
    await settle('failed', code);
    if (!(error instanceof AppError)) console.error(JSON.stringify({ event: 'library_action_failed', audit: auditId, error: redact(String(error), [channel.token]) }));
    throw error;
  }
  const tempPassword = typeof raw.temp_password === 'string' && raw.temp_password ? raw.temp_password : undefined;
  const secrets = [channel.token, ...(tempPassword ? [tempPassword] : [])];
  if (raw.ok !== true) {
    const code = text(raw.code, 60) || 'REFUSED';
    await settle(code === 'UNSUPPORTED' ? 'unsupported' : 'failed', code);
    notify(ctx, { id: projectId, name: project.name }, parsed, auditId, false, code === 'UNSUPPORTED' ? 'Dự án chưa hỗ trợ thao tác này' : `Bị từ chối (mã ${redact(code, secrets)})`);
    return { ok: false, code, audit_id: auditId };
  }
  const accountId = text(raw.account_id, 200) || parsed.accountId;
  await settle('ok', '', accountId);
  console.info(JSON.stringify({
    event: 'library_action', audit: auditId, project: projectId, scope: parsed.scope, action: parsed.action, actor: ctx.actor.id,
    temp_password_issued: Boolean(tempPassword),
  }));
  notify(ctx, { id: projectId, name: project.name }, parsed, auditId, true, 'Xong');
  return {
    ok: true, account_id: accountId, ...(tempPassword ? { temp_password: tempPassword } : {}),
    must_change: raw.must_change !== false, sessions_revoked: raw.sessions_revoked === true, audit_id: auditId,
  };
}

/** One structured log line (the Discord notice was retired, ADR 0116): who, what, on which account of which project, and
 * how it ended. Never the reason (free text) or any password; the audit row stays the record. */
function notify(
  ctx: Ctx, project: { id: string; name: string }, parsed: { action: AccountAction; scope: string; tenant_id: string; accountId: string },
  auditId: number, ok: boolean, result: string,
): void {
  const where = parsed.scope === 'platform' ? 'Tài khoản nền tảng' : `Khách hàng ${parsed.tenant_id}`;
  console.info(JSON.stringify({
    event: 'library_action_notice', project: project.id, audit: auditId, actor: ctx.actor.id, action: parsed.action, ok, result,
    where, account: parsed.accountId,
  }));
}

export interface AuditRow {
  id: number; actor: string; org: string; project_id: string; scope: string; tenant_id: string; account_id: string;
  action: string; reason: string; result: string; error_code: string; ip: string; created_at: string;
}

/** The owner sees every action; an organisation admin sees their organisation's; others none. */
export async function listLibraryAudit(ctx: Ctx, projectId?: string): Promise<AuditRow[]> {
  if (!(await isLibraryAdmin(ctx))) throw forbidden();
  const org = scopedOrg(ctx);
  const where = [org === null ? '' : 'org = ?', projectId ? 'project_id = ?' : ''].filter(Boolean);
  const { results } = await ctx.env.DB.prepare(
    `SELECT * FROM library_actions ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY id DESC LIMIT 200`,
  ).bind(...(org === null ? [] : [org]), ...(projectId ? [projectId] : [])).all<AuditRow>();
  return results;
}
