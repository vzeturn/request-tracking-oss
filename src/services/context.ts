import { billedOrg } from '../deployment';
import { AppError, invalid, type Actor, type Env } from '../env';

/** What every use case needs: bindings, who is acting, and a way to finish side work after the response. */
export interface Ctx {
  env: Env;
  actor: Actor;
  defer: (work: Promise<unknown>) => void;
}

/**
 * The agent works only on what the owner has taken on. Until then a request (or its question round) is the
 * owner's to decide, so the agent may read it but not ask, plan, estimate, comment or log work on it.
 */
export function assertReleasedToAgent(ctx: Ctx, row: Record<string, unknown>): void {
  if (ctx.actor.kind !== 'agent') return;
  const waiting = row.status === 'submitted' || (row.status === 'needs_info' && row.resume_status === 'submitted');
  if (waiting) throw new AppError(409, 'NOT_APPROVED', 'Yêu cầu chưa được chủ dự án nhận. AI chỉ xử lý sau khi chủ dự án duyệt.');
}

export const isStaff = (ctx: Ctx): boolean => ctx.actor.kind === 'owner' || ctx.actor.kind === 'agent';

/**
 * Costs and invoices concern the billed organisation only (var BILLED_ORG, src/deployment.ts; other projects belong to
 * the owner's own organisation, ADR 0014): the owner, the agent and that organisation's people.
 */
export const canSeeBilling = (ctx: Ctx): boolean => {
  if (ctx.actor.scope !== undefined) return false;
  const billed = billedOrg(ctx.env);
  return isStaff(ctx) || (billed !== '' && ctx.actor.org === billed);
};

/**
 * Which organisation's costs the actor sees on the cost page: null for the owner and the agent (every project, the
 * owner's own organisation included — RT-0391), the person's own organisation otherwise. Invoicing does not use this:
 * an invoice is always for billedOrg(env), so it passes that organisation explicitly.
 */
export const billingOrg = (ctx: Ctx): string | null => (isStaff(ctx) ? null : (ctx.actor.org ?? billedOrg(ctx.env)));

/** The owner and the agent may narrow costs to one organisation (RT-0425); a partner always sees only its own. */
export const costOrg = (ctx: Ctx, wanted: string | undefined | null): string | null => {
  if (!isStaff(ctx)) return billingOrg(ctx);
  if (!wanted) return null;
  if (!/^[a-z0-9-]{1,40}$/.test(wanted)) throw invalid('org không hợp lệ.');
  return wanted;
};

/**
 * The organisation whose projects the actor may see: null for the owner and the agent (everything), the person's own
 * organisation otherwise. A partner or viewer without one sees nothing rather than everything. A capture session
 * (RT-0193) sees only its request's organisation, whatever the test account's role.
 */
export const scopedOrg = (ctx: Ctx): string | null =>
  (ctx.actor.scope !== undefined ? (ctx.actor.org ?? '') : isStaff(ctx) ? null : (ctx.actor.org ?? ''));

/**
 * SQL tail that makes a follow-up write happen only when the guarded UPDATE of the request in the same
 * batch really applied (it stamps `updated_at` with a timestamp nobody else has). Bind: requestId, stamp.
 */
export const APPLIED = 'EXISTS (SELECT 1 FROM requests WHERE id = ? AND updated_at = ?)';

/**
 * RT-1598: who answers a wait that ends because its blocker finished (auto-unblock). A machine, never the person whose
 * act closed the blocker: the answer used to carry that name ("Chủ dự án"), so reports counted it as a human touch.
 * Owner kind keeps the answer semantics (answered events by the owner side end a wait); the "Hệ thống" name keeps it
 * out of owner-touch counts.
 */
export const UNBLOCK_ACTOR = { name: 'Hệ thống (mở khoá tự động)', kind: 'owner' } as const;

export function eventStmt(
  ctx: Ctx, requestId: number, kind: string, detail: string, stamp: string, guarded = false,
): D1PreparedStatement {
  const sql =
    'INSERT INTO events (request_id, actor, actor_kind, kind, detail, created_at) SELECT ?, ?, ?, ?, ?, ?' +
    (guarded ? ` WHERE ${APPLIED}` : '');
  const binds: unknown[] = [requestId, ctx.actor.name, ctx.actor.kind, kind, detail, stamp];
  if (guarded) binds.push(requestId, stamp);
  return ctx.env.DB.prepare(sql).bind(...binds);
}

/** A unique, strictly increasing-enough stamp for the guarded update (ISO time with a random tail in the ms). */
export function stamp(): string {
  return new Date().toISOString();
}
