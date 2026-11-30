import { forbidden } from '../env';
import type { Ctx } from './context';
import { partnerCheckReport, REPORT_DAYS } from './partnerCheckReport';

/**
 * RT-1050 slice G (ADR 0130): the autonomous-testing board. Three numbers answer "can we drop the on-site tester":
 * how many partner_checks a registered verifier could run, how many deliveries closed with no person asked, and how many
 * defects slipped past acceptance (a delivered request reopened or sent back afterwards). Read-only.
 */

export interface VerificationMetrics {
  days: number;
  delivered: number;
  with_partner_check: number;
  /** Share (0-100) of partner_checks whose group has a verifier; null when there were none. */
  self_checkable_pct: number | null;
  /** Share (0-100) of deliveries closed without any partner_check; null when nothing was delivered. */
  closed_without_person_pct: number | null;
  /** Reopen events by a person on requests delivered before the event, in the window. */
  escaped_defects: number;
  unclassified_checks: number;
}

const pct = (part: number, whole: number): number | null => (whole ? Math.round((part / whole) * 1000) / 10 : null);

export async function verificationMetrics(ctx: Ctx, days = REPORT_DAYS, now = Date.now()): Promise<VerificationMetrics> {
  if (ctx.actor.kind !== 'owner' && ctx.actor.kind !== 'agent') throw forbidden();
  const since = new Date(now - days * 86_400_000).toISOString();
  const totals = await ctx.env.DB.prepare(
    "SELECT COUNT(*) AS delivered, COALESCE(SUM(CASE WHEN partner_check <> '' THEN 1 ELSE 0 END), 0) AS checked " +
      'FROM requests WHERE delivered_at IS NOT NULL AND delivered_at >= ?',
  ).bind(since).first<{ delivered: number; checked: number }>();
  const escaped = await ctx.env.DB.prepare(
    "SELECT COUNT(*) AS n FROM events e JOIN requests r ON r.id = e.request_id WHERE e.kind = 'action:reopen' " +
      "AND e.created_at >= ? AND e.actor_kind <> 'agent' AND r.delivered_at IS NOT NULL AND r.delivered_at < e.created_at",
  ).bind(since).first<{ n: number }>();
  const report = await partnerCheckReport(ctx, days, now);
  const delivered = Number(totals?.delivered ?? 0);
  const checked = Number(totals?.checked ?? 0);
  return {
    days, delivered, with_partner_check: checked,
    self_checkable_pct: pct(report.auto_checkable_total, report.total),
    closed_without_person_pct: pct(delivered - checked, delivered),
    escaped_defects: Number(escaped?.n ?? 0),
    unclassified_checks: report.unclassified,
  };
}
