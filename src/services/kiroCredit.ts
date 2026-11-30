import type { Env } from '../env';
import { apiKeys } from '../ai/client';
import { cycleStart, dayStart, daysLeftInCycle, keyCap, keyResetDay, nextReset, DAY_MS, DAY_OFFSET_MS } from '../ai/keyCycle';
import { getSetting, setSetting } from './settings';

/**
 * Daily Kiro credit report (RT-1182 e, ADR 0158). Key 3 is a Kiro key: 10 000 credits a month at 0.02 USD each (the
 * cap of keyCycle.ts), reset on the 1st (Vietnam time), and credit left at the reset is lost. Once a Vietnam day after
 * REPORT_HOUR the hub works out what key 3 used and has left in its cycle, the recent daily rate and the cycle's
 * forecast; the report is logged (owner_notice / kiro_credit_report), stored in setting `kiro_credit_report` and served on
 * /api/metrics/ai. When the forecast leaves more than the threshold unused, the owner gets one alert (playbook
 * hub_kiro_credit) until the forecast is back under it.
 *
 * Setting `kiro_surplus_alert` = {"pct": 1-100, "until": ISO instant or ""}: the threshold and its expiry; no setting,
 * a bad value or a past `until` = the default 30 % (owner 2026-11-25).
 * Spend is ai_usage.cost_usd, the token price of each call (ADR 0106), converted at 0.02 USD a credit: an estimate
 * of the Kiro credit, which Kiro meters itself.
 */
export const KIRO_SLOT = 3;
export const USD_PER_CREDIT = 0.02;
export const KIRO_SURPLUS_SETTING = 'kiro_surplus_alert';
export const KIRO_SURPLUS_DEFAULT_PCT = 30;
export const KIRO_REPORT_SETTING = 'kiro_credit_report';
const REPORT_DAY_SETTING = 'kiro_credit_report_day';
/** Local hour (Vietnam time) from which the day's report is due. */
export const REPORT_HOUR = 8;
/** Complete days the daily rate is read from (fewer early in a cycle). */
const RATE_DAYS = 7;

export interface SurplusRule { pct: number; until: string; source: 'setting' | 'default' }

/** The threshold in force: the stored one until its `until` ("" = no end), else the default. */
export function surplusRule(raw: string, now: number): SurplusRule {
  const fallback: SurplusRule = { pct: KIRO_SURPLUS_DEFAULT_PCT, until: '', source: 'default' };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return fallback; // empty or not JSON: no rule stored
  }
  if (!parsed || typeof parsed !== 'object') return fallback;
  const { pct, until } = parsed as { pct?: unknown; until?: unknown };
  if (typeof pct !== 'number' || !(pct >= 1 && pct <= 100)) return fallback;
  const end = typeof until === 'string' ? until.trim() : '';
  if (end !== '') {
    const at = Date.parse(end);
    if (!Number.isFinite(at) || at <= now) return fallback;
  }
  return { pct, until: end, source: 'setting' };
}

export interface ForecastInput {
  cap: number;
  /** Spent in the whole current cycle, today included. */
  cycleSpent: number;
  todaySpent: number;
  /** Spent in the last `recentDays` complete local days (inside the cycle). */
  recentSpent: number;
  recentDays: number;
  /** Local days left in the cycle, today included. */
  daysLeft: number;
  now: number;
}
export interface Forecast { rateUsd: number; forecastUsd: number; surplusUsd: number; surplusPct: number; runsOutAt: string }

/** The cycle's spend if the recent daily rate holds: today at least the rate, then the rate for each day left. */
export function kiroForecast(i: ForecastInput): Forecast {
  const rateUsd = i.recentDays > 0 ? i.recentSpent / i.recentDays : i.todaySpent;
  const before = Math.max(0, i.cycleSpent - i.todaySpent);
  const forecastUsd = before + Math.max(i.todaySpent, rateUsd) + rateUsd * Math.max(0, i.daysLeft - 1);
  const surplusUsd = Math.max(0, i.cap - forecastUsd);
  const surplusPct = i.cap > 0 ? (surplusUsd / i.cap) * 100 : 0;
  const runsOutAt = rateUsd > 0 && forecastUsd >= i.cap
    ? new Date(i.now + (Math.max(0, i.cap - i.cycleSpent) / rateUsd) * DAY_MS).toISOString()
    : '';
  return { rateUsd, forecastUsd, surplusUsd, surplusPct, runsOutAt };
}

export interface KiroCreditReport {
  slot: number; day: string; cap_usd: number; cap_credits: number; spent_usd: number; spent_credits: number;
  remaining_usd: number; remaining_credits: number; cycle_start: string; reset_at: string; days_left: number;
  daily_rate_usd: number; rate_days: number; forecast_usd: number; surplus_usd: number; surplus_pct: number;
  /** When the rate spends the credit before the reset; "" when it does not. */
  runs_out_at: string;
  /** Spend this cycle on rows whose key is unknown (key_slot 0): not counted above. */
  unattributed_usd: number;
  threshold_pct: number; threshold_until: string; alert: boolean;
}

const round = (v: number, places = 4): number => Math.round(v * 10 ** places) / 10 ** places;
const credits = (usd: number): number => Math.round(usd / USD_PER_CREDIT);
const localDay = (now: number): string => new Date(now + DAY_OFFSET_MS).toISOString().slice(0, 10);

export const hasKiroKey = (env: Env): boolean => apiKeys(env).some((k) => k.slot === KIRO_SLOT);

/** Key 3's credit now; null when key 3 is not set. */
export async function kiroCreditReport(env: Env, now: number): Promise<KiroCreditReport | null> {
  if (!hasKiroKey(env)) return null;
  const cap = keyCap(env, KIRO_SLOT);
  const resetDay = keyResetDay(env, KIRO_SLOT);
  const start = cycleStart(now, resetDay);
  const today = Date.parse(dayStart(now));
  const recentFrom = Math.max(start, today - RATE_DAYS * DAY_MS);
  const recentDays = Math.max(0, Math.round((today - recentFrom) / DAY_MS));
  const iso = (ms: number): string => new Date(ms).toISOString();
  const row = await env.DB.prepare(
    `SELECT COALESCE(SUM(CASE WHEN key_slot = ? THEN cost_usd END), 0) AS cycle,
            COALESCE(SUM(CASE WHEN key_slot = ? AND created_at >= ? THEN cost_usd END), 0) AS today,
            COALESCE(SUM(CASE WHEN key_slot = ? AND created_at >= ? AND created_at < ? THEN cost_usd END), 0) AS recent,
            COALESCE(SUM(CASE WHEN key_slot = 0 THEN cost_usd END), 0) AS unknown
     FROM ai_usage WHERE key_slot IN (0, ?) AND created_at >= ?`,
  ).bind(KIRO_SLOT, KIRO_SLOT, iso(today), KIRO_SLOT, iso(recentFrom), iso(today), KIRO_SLOT, iso(start))
    .first<{ cycle: number; today: number; recent: number; unknown: number }>();
  const spent = row?.cycle ?? 0;
  const daysLeft = daysLeftInCycle(now, resetDay);
  const f = kiroForecast({ cap, cycleSpent: spent, todaySpent: row?.today ?? 0, recentSpent: row?.recent ?? 0, recentDays, daysLeft, now });
  const rule = surplusRule(await getSetting(env, KIRO_SURPLUS_SETTING), now);
  return {
    slot: KIRO_SLOT, day: localDay(now), cap_usd: cap, cap_credits: credits(cap), spent_usd: round(spent), spent_credits: credits(spent),
    remaining_usd: round(Math.max(0, cap - spent)), remaining_credits: credits(Math.max(0, cap - spent)),
    cycle_start: iso(start), reset_at: iso(nextReset(now, resetDay)), days_left: daysLeft,
    daily_rate_usd: round(f.rateUsd), rate_days: recentDays, forecast_usd: round(f.forecastUsd), surplus_usd: round(f.surplusUsd),
    surplus_pct: round(f.surplusPct, 1), runs_out_at: f.runsOutAt && Date.parse(f.runsOutAt) < nextReset(now, resetDay) ? f.runsOutAt : '',
    unattributed_usd: round(row?.unknown ?? 0),
    threshold_pct: rule.pct, threshold_until: rule.until,
    // A rate needs one complete day: on a cycle's first day the forecast is not read yet.
    alert: recentDays >= 1 && f.surplusPct > rule.pct,
  };
}

/** The report as one owner-notice line (Vietnamese, like every hub notice). */
export function reportText(r: KiroCreditReport): string {
  const reset = localDay(Date.parse(r.reset_at) - 1);
  const used = `đã dùng ${r.spent_credits}/${r.cap_credits} credit (${r.spent_usd.toFixed(2)} USD), còn ${r.remaining_credits} credit đến hết ngày ${reset}`;
  const pace = r.rate_days > 0
    ? `tốc độ ${r.daily_rate_usd.toFixed(2)} USD/ngày (${r.rate_days} ngày gần nhất), dự báo cả kỳ ${r.forecast_usd.toFixed(2)} USD`
    : 'chưa đủ một ngày trọn để dự báo';
  const end = r.runs_out_at ? `dùng hết khoảng ${localDay(Date.parse(r.runs_out_at))}` : `dự báo dư ${Math.round(r.surplus_pct)}% (ngưỡng ${r.threshold_pct}%)`;
  const head = r.alert ? '⚠️ **Credit Kiro (khoá 3) sắp bỏ phí.**' : 'Credit Kiro (khoá 3):';
  const tail = r.alert ? ' Chuyển thêm việc nền sang khoá 3 (RT-1182 c) để không mất credit khi reset.' : '';
  return `${head} ${used}; ${pace}; ${end}.${tail}`;
}

export type KiroTick = 'off' | 'not_due' | 'ok' | 'alerted';

/**
 * Cron job: the day's report once a Vietnam day after REPORT_HOUR. A surplus over the threshold is a call (one alert per
 * episode, deduped by noticeFor); otherwise the report goes as a plain notice, which also closes an open alert.
 */
export async function runKiroCreditReport(env: Env, now: number, send: (message: string, call: boolean) => Promise<void>): Promise<KiroTick> {
  if (!hasKiroKey(env)) return 'off';
  const day = localDay(now);
  if (new Date(now + DAY_OFFSET_MS).getUTCHours() < REPORT_HOUR || (await getSetting(env, REPORT_DAY_SETTING)) === day) return 'not_due';
  const report = (await kiroCreditReport(env, now))!;
  const at = new Date(now).toISOString();
  await setSetting(env, KIRO_REPORT_SETTING, JSON.stringify(report), at);
  console.info(JSON.stringify({ event: 'kiro_credit_report', ...report }));
  await send(reportText(report), report.alert);
  await setSetting(env, REPORT_DAY_SETTING, day, at);
  return report.alert ? 'alerted' : 'ok';
}
