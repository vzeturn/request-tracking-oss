import { escapeRegExp, legacySystemNames } from '../deployment';
import { forbidden } from '../env';
import type { Ctx } from './context';
import { PARTNER_GROUPS } from './verifiers';

/**
 * RT-1048 (M4, ADR 0126): measures what partners are asked to check, so the work can move to automated verifiers.
 * Each delivered partner_check text over the window is classified into the eight groups of ADR 0124 by wording; a group
 * with a registered verifier is "auto-checkable" (the hub can run it on the live product instead of asking a person).
 * Read-only: it does not close or change any request.
 */

export const REPORT_DAYS = 30;

/**
 * Wording that puts a partner_check into a group; first match wins, order is most specific first. Group 5 also names the
 * deployment's legacy systems (var LEGACY_SYSTEM_NAMES).
 */
const groupPatterns = (legacy: readonly string[]): Array<[number, RegExp]> => [
  [8, /(mfa|otp|đăng nhập|dang nhap|cloudflare access|2fa|xác thực hai)/i],
  [7, /(vnpt|misa|cổng (hóa đơn|hoá đơn)|hóa đơn điện tử|hoá đơn điện tử|gateway|payoo|vnpay|momo)/i],
  [5, new RegExp(`(đối soát|đối chiếu|so với (${[...legacy.map(escapeRegExp), 'bản cũ'].join('|')})|legacy|reconcile)`, 'i')],
  [4, /(on-?prem|máy chủ khách|cài (đặt )?(trên|lên)|windows|installer|msi)/i],
  [2, /(thiết bị thật|điện thoại|ios|android|testflight|apk|app mobile)/i],
  [1, /(máy in|in phiếu|đầu đọc|quét mã|scanner|printer|thiết bị ngoại vi|cân)/i],
  [3, /(e-?mail|hộp thư|inbox|thư (đến|gửi))/i],
  [6, /(giao diện|màn hình|bố cục|thiết kế|ui\b|ux\b|hiển thị|screenshot)/i],
];

/** Group 1-8 of a partner_check text, or 0 when no wording matches (a person decides, not automatable by a group). */
export function classifyPartnerCheck(text: string, legacy: readonly string[] = []): number {
  for (const [group, pattern] of groupPatterns(legacy)) if (pattern.test(text)) return group;
  return 0;
}

export interface GroupReport { group: number; label: string; count: number; verifiers: number; auto_checkable: boolean }
export interface PartnerCheckReport {
  days: number; total: number; groups: GroupReport[]; unclassified: number; auto_checkable_total: number; owner_waits: number;
}

/** Counts partner_checks delivered in the last `days` days by group, with the verifier coverage of each group. */
export async function partnerCheckReport(ctx: Ctx, days = REPORT_DAYS, now = Date.now()): Promise<PartnerCheckReport> {
  if (ctx.actor.kind !== 'owner' && ctx.actor.kind !== 'agent') throw forbidden();
  const since = new Date(now - days * 86_400_000).toISOString();
  const { results: checks } = await ctx.env.DB.prepare(
    "SELECT partner_check FROM requests WHERE partner_check <> '' AND delivered_at IS NOT NULL AND delivered_at >= ?",
  ).bind(since).all<{ partner_check: string }>();
  const { results: verifiers } = await ctx.env.DB.prepare('SELECT partner_group, COUNT(*) AS n FROM verifiers GROUP BY partner_group')
    .all<{ partner_group: number; n: number }>();
  const covered = new Map((verifiers ?? []).map((row) => [Number(row.partner_group), Number(row.n)]));
  const counts = new Map<number, number>();
  const legacy = legacySystemNames(ctx.env);
  for (const row of checks ?? []) {
    const group = classifyPartnerCheck(String(row.partner_check), legacy);
    counts.set(group, (counts.get(group) ?? 0) + 1);
  }
  const groups = Object.entries(PARTNER_GROUPS).map(([key, label]): GroupReport => {
    const group = Number(key);
    const verifiersN = covered.get(group) ?? 0;
    return { group, label, count: counts.get(group) ?? 0, verifiers: verifiersN, auto_checkable: verifiersN > 0 };
  });
  const owner = await ctx.env.DB.prepare(
    "SELECT COUNT(*) AS n FROM events WHERE kind = 'waiting' AND created_at >= ? AND detail LIKE 'Chờ chủ dự án%'",
  ).bind(since).first<{ n: number }>();
  return {
    days, total: (checks ?? []).length, groups, unclassified: counts.get(0) ?? 0,
    auto_checkable_total: groups.filter((g) => g.auto_checkable).reduce((sum, g) => sum + g.count, 0),
    owner_waits: Number(owner?.n ?? 0),
  };
}
