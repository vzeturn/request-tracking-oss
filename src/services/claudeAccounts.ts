import { handOverLimited } from './limitHandover';
import { AppError, forbidden, invalid, nowIso, type Env } from '../env';
import { modeOf } from './accountModes';
import { setAccountConfig, withAccountConfig } from './accountConfig';
import { ACCOUNT_IDS, accountName, isAccountId, type AccountId } from './accountIds';
import {
  DEFAULT_PLANS, planOf, fireTargets, laneOf, laneOrgs, modelsOf, silentNow, limitHold, stopPctsOf, MEASURE_PROBE_GAP_MS, projectsOf, preferOf, type LimitHold,
} from './accountLanes';
import type { Ctx } from './context';
import { getSetting, setSetting } from './settings';
import { estimateWithBurn, pickReading, usableTokens, type BurnRate } from './usageEstimate';

/** F5 usage panel flag (RT-1539): setting orca_f5_enabled = "1" AND orca_f5_enabled_until (ISO) in the future; off otherwise. */
export async function orcaF5Enabled(env: Env, now: number): Promise<boolean> {
  if ((await getSetting(env, 'orca_f5_enabled')).trim() !== '1') return false;
  const until = Date.parse(await getSetting(env, 'orca_f5_enabled_until'));
  return Number.isFinite(until) && until > now;
}

/**
 * The owner's Claude account bar (RT-0551, ADR 0090). Each machine's status line saves the account's 5-hour and 7-day
 * usage; agent/claude_limits_push.py pushes it here. The billing date has no API, so the owner sets it by hand. The
 * view merges both with what the hub itself knows (plan, lane, cooldown after a 429) and grades each part. Owner only.
 */

/** The hub's account list (accountLanes.ACCOUNT_IDS, RT-0659): '1' to '4'. */
export const CLAUDE_ACCOUNTS = ACCOUNT_IDS;
export type ClaudeAccount = AccountId;
export type Level = 'ok' | 'warning' | 'critical';

/** A limit at or above this share of the window warns, and at or above the second one is critical. */
export const LIMIT_WARN_PCT = 80;
export const LIMIT_CRITICAL_PCT = 95;
/** Billing due in this many days or fewer warns; in one day or fewer (or overdue) is critical. */
export const BILLING_WARN_DAYS = 3;
export const BILLING_CRITICAL_DAYS = 1;
/** A reading older than this is shown as stale: the machine has stopped pushing or the status line has not run. */
export const STALE_MS = 6 * 3600_000;
/** A reading stamped further ahead of the hub's clock than this is refused (a wrong clock, not a reading). */
const MAX_AHEAD_MS = 10 * 60_000;
/** Usage can pass 100 % (extra usage); anything past this is not a reading. */
const MAX_PCT = 1000;
const VN_OFFSET_MS = 7 * 3600_000;
const DAY_MS = 86400_000;

const isAccount = isAccountId;
const hubName = accountName;
/** Plan shown for an account the hub has no routine for and no stored plan: Pro for account 3 (RT-0659), else none. */
const fallbackPlan = (account: ClaudeAccount): string | null => (DEFAULT_PLANS[hubName(account)] === 'max' ? null : DEFAULT_PLANS[hubName(account)]);
const RANK: Record<Level, number> = { ok: 0, warning: 1, critical: 2 };
const worst = (levels: Level[]): Level => levels.reduce<Level>((a, b) => (RANK[b] > RANK[a] ? b : a), 'ok');

export function limitLevel(pct: number | null): Level {
  if (pct === null) return 'ok';
  if (pct >= LIMIT_CRITICAL_PCT) return 'critical';
  return pct >= LIMIT_WARN_PCT ? 'warning' : 'ok';
}

export interface BillingDue { next_due: string; days_left: number; level: Level }

const vnToday = (now: number): string => new Date(now + VN_OFFSET_MS).toISOString().slice(0, 10);
const daysBetween = (from: string, to: string): number => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY_MS);
/** The date of `day` in a month (year, 0-based month), on the month's last day when it is shorter. */
function dayInMonth(year: number, month: number, day: number): string {
  const last = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  return new Date(Date.UTC(year, month, Math.min(day, last))).toISOString().slice(0, 10);
}

/**
 * The next billing date on Vietnam dates: a set date while it lies ahead (today counts), otherwise the next time the
 * day of month comes round, otherwise the set date even when past (then overdue, critical). Null when nothing is set.
 */
export function billingDue(day: number | null, date: string | null, now: number): BillingDue | null {
  const today = vnToday(now);
  let next: string | null = null;
  if (date && date >= today) next = date;
  else if (day !== null) {
    const [year, month] = [Number(today.slice(0, 4)), Number(today.slice(5, 7)) - 1];
    next = dayInMonth(year, month, day);
    if (next < today) next = dayInMonth(year, month + 1, day);
  } else if (date) next = date;
  if (!next) return null;
  const left = daysBetween(today, next);
  const level: Level = left <= BILLING_CRITICAL_DAYS ? 'critical' : left <= BILLING_WARN_DAYS ? 'warning' : 'ok';
  return { next_due: next, days_left: left, level };
}

interface Row {
  account: ClaudeAccount; label: string; plan: string; billing_day: number | null; billing_date: string | null;
  five_hour_pct: number | null; five_hour_resets_at: string | null; seven_day_pct: number | null; seven_day_resets_at: string | null;
  reading_at: string | null; machine: string;
}

export interface LimitView { pct: number; resets_at: string | null; expired: boolean; level: Level }
export interface AccountView {
  account: ClaudeAccount;
  label: string;
  plan: string | null;
  /** The hub has a routine for this account (it can be woken for cloud work). */
  configured: boolean;
  /** Organisations in the account's lane, and those it works right now (null: every organisation). */
  lane: string[];
  lane_now: string[] | null;
  /** Projects the account is dedicated to (RT-0659); empty when it works any project of its lane. */
  projects: string[];
  /** Projects the account works first; it still takes others when idle. */
  prefer: string[];
  /** Models the account runs (RT-0793): sonnet/opus/fable as set by the owner, haiku always; stored overrides the ROUTINE_MODELS env. */
  models: string[];
  /** Paused by the hub after a usage-limit refusal until then; null when not paused. */
  cooldown_until: string | null;
  /** The owner's pause (RT-0678): paused takes no new work; until is empty for an open-ended pause. */
  mode: { mode: 'active' | 'paused' | 'drain' | 'reserve'; until: string; reason: string };
  /** Held back by the usage gates (5-hour >= 90 %, weekly >= 95 % outside the last 6 h); null when not held. */
  limit_hold: LimitHold | null;
  /** Where the shown limits come from (RT-0678): a real machine reading, or the hub's estimate from cloud token usage. */
  measure: { source: 'real' | 'estimate' | 'none'; confidence: 'high' | 'medium' | 'low' | null; data_until: string | null; five_hour_usd: number | null; seven_day_usd: number | null };
  /** No fresh limit reading (owner 2026-11-22): out of dispatch until it reports; the hub asks again at next_probe_at. */
  silent: boolean;
  next_probe_at: string | null;
  machine: string;
  reading_at: string | null;
  stale: boolean;
  five_hour: LimitView | null;
  seven_day: LimitView | null;
  /** Estimated tokens still usable now (tighter window x plan capacity x measured tokens per USD); null without a reading. */
  tokens_left: number | null;
  /** Recent burn in percentage points per hour from the cloud sessions' usage (F5, RT-1539); null without usage data. */
  burn: BurnRate | null;
  billing: (Partial<BillingDue> & { day: number | null; date: string | null }) | null;
  level: Level;
}

function limitView(pct: number | null, resetsAt: string | null, now: number): LimitView | null {
  if (pct === null) return null;
  // A window that has reset since the reading no longer holds that usage: shown, but not a warning.
  const expired = resetsAt !== null && Date.parse(resetsAt) <= now;
  return { pct, resets_at: resetsAt, expired, level: expired ? 'ok' : limitLevel(pct) };
}

/** Share of a window still left, whole percent; a window that has reset is fully free; null without a reading. */
function leftOf(view: LimitView | null): number | null {
  return view === null ? null : view.expired ? 100 : Math.max(0, 100 - view.pct);
}

async function view(env: Env, account: ClaudeAccount, row: Row | null, now: number): Promise<AccountView> {
  const name = hubName(account);
  const target = fireTargets(env).find((t) => t.name === name);
  const until = await getSetting(env, `standby_cooldown_${name}`);
  const cooldown = until && Date.parse(until) > now ? until : null;
  const readingAt = row?.reading_at ?? null;
  const silent = await silentNow(env, row, now);
  const lastProbe = await getSetting(env, `measure_probe_${name}`);
  const stale = readingAt !== null && now - Date.parse(readingAt) > STALE_MS;
  const plan = target?.plan ?? (row?.plan || fallbackPlan(account));
  const { estimate, burn } = await estimateWithBurn(env, account, planOf(plan ?? undefined), now);
  const chosen = pickReading(row, estimate, now);
  const shown = chosen.source === 'estimate' ? chosen.reading : row;
  const five = limitView(shown?.five_hour_pct ?? null, shown?.five_hour_resets_at ?? null, now);
  const seven = limitView(shown?.seven_day_pct ?? null, shown?.seven_day_resets_at ?? null, now);
  const measure: AccountView['measure'] = chosen.source === 'estimate' && estimate
    ? { source: 'estimate', confidence: estimate.confidence, data_until: estimate.data_until, five_hour_usd: estimate.five_hour_usd, seven_day_usd: estimate.seven_day_usd }
    : { source: chosen.source, confidence: chosen.source === 'real' ? 'high' : null, data_until: null, five_hour_usd: null, seven_day_usd: null };
  const day = row?.billing_day ?? null;
  const date = row?.billing_date ?? null;
  const due = billingDue(day, date, now);
  const billing = day === null && date === null ? null : { day, date, ...(due ?? {}) };
  return {
    account,
    label: row?.label ?? '',
    plan,
    configured: Boolean(target),
    lane: laneOf(env, name),
    lane_now: target ? await laneOrgs(env, name, now) : null,
    projects: projectsOf(env, name),
    prefer: preferOf(env, name),
    models: modelsOf(env, name),
    cooldown_until: cooldown,
    limit_hold: row ? limitHold(row, now, await stopPctsOf(env)) : null,
    measure,
    mode: await modeOf(env, name, now).then(({ mode, until, reason }) => ({ mode, until, reason })),
    silent,
    next_probe_at: silent && target ? new Date(Math.max(now, Date.parse(lastProbe || '1970-01-01T00:00:00Z') + MEASURE_PROBE_GAP_MS)).toISOString() : null,
    machine: row?.machine ?? '',
    reading_at: readingAt,
    stale,
    five_hour: five,
    seven_day: seven,
    tokens_left: await usableTokens(env, planOf(plan ?? undefined), { five: leftOf(five), week: leftOf(seven) }, now),
    burn,
    billing,
    level: worst([five?.level ?? 'ok', seven?.level ?? 'ok', due?.level ?? 'ok', cooldown ? 'critical' : 'ok']),
  };
}

function ownerOnly(ctx: Ctx): void {
  // A capture session (RT-0193) is a test account, never the owner; it is refused like any other role.
  if (ctx.actor.kind !== 'owner' || ctx.actor.scope !== undefined) throw forbidden();
}

async function rows(env: Env): Promise<Map<ClaudeAccount, Row>> {
  const { results } = await env.DB.prepare(
    `SELECT account, label, plan, billing_day, billing_date, five_hour_pct, five_hour_resets_at, seven_day_pct,
            seven_day_resets_at, reading_at, machine FROM claude_accounts ORDER BY account`,
  ).all<Row>();
  return new Map((results ?? []).filter((r) => isAccount(r.account)).map((r) => [r.account, r]));
}

/** Every account the hub has a routine for or has a row for; account 1 always, so the bar never shows nothing. */
export async function ownerClaudeAccounts(ctx: Ctx, now = Date.now()): Promise<{ accounts: AccountView[]; orca_f5: boolean }> {
  ownerOnly(ctx);
  const stored = await rows(ctx.env);
  const env = await withAccountConfig(ctx.env);
  const configured = new Set(fireTargets(env).map((t) => t.name));
  const shown = CLAUDE_ACCOUNTS.filter((a) => a === '1' || stored.has(a) || configured.has(hubName(a)));
  return { accounts: await Promise.all(shown.map((a) => view(env, a, stored.get(a) ?? null, now))), orca_f5: await orcaF5Enabled(ctx.env, now) };
}

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const validDate = (value: string): boolean => ISO_DATE.test(value) && new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) === value;

/** An ISO timestamp in its canonical UTC form, or null; anything else is a 400 naming the field. */
function isoOrNull(value: unknown, field: string): string | null {
  if (value === null || value === undefined) return null;
  const ms = typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(value) ? Date.parse(value) : NaN;
  if (!Number.isFinite(ms)) throw invalid(`${field} không phải thời điểm ISO hợp lệ.`, { [field]: 'iso' });
  return new Date(ms).toISOString();
}

function limitInput(value: unknown, field: string, required: boolean): { pct: number | null; resets: string | null } {
  if (value === null || value === undefined) {
    if (required) throw invalid(`Thiếu ${field}.`, { [field]: 'required' });
    return { pct: null, resets: null };
  }
  const item = value as { used_percentage?: unknown; resets_at?: unknown };
  const pct = item.used_percentage;
  if (typeof pct !== 'number' || !Number.isFinite(pct) || pct < 0 || pct > MAX_PCT) {
    throw invalid(`${field}.used_percentage phải là số từ 0 đến ${MAX_PCT}.`, { [field]: 'range' });
  }
  return { pct, resets: isoOrNull(item.resets_at, `${field}.resets_at`) };
}

/**
 * One machine's reading of an account (POST /api/ingest/claude-limits, ingest bearer). A reading not newer than the
 * stored one is not kept (`stored: false`): two machines on one account, or a re-push, never move the bar backwards.
 */
export async function ingestClaudeLimits(env: Env, body: unknown, now = Date.now()): Promise<{ stored: boolean; reason?: 'stale' | 'probe_failed' }> {
  const input = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
  if (!isAccount(input.account)) {
    throw invalid(`account phải là một trong ${CLAUDE_ACCOUNTS.map((a) => `"${a}"`).join(', ')}.`, { account: 'allowed' });
  }
  if (typeof input.probe_error === 'string' && input.reading_at === undefined) {
    // The session's own probe failed: keep why, per account, where the owner can read it (settings limits_probe_error_<n>).
    await setSetting(env, `limits_probe_error_${input.account}`, `${nowIso()} ${input.probe_error.slice(0, 300)}`, nowIso());
    return { stored: false, reason: 'probe_failed' };
  }
  const machine = input.machine ?? '';
  if (typeof machine !== 'string' || machine.length > 80) throw invalid('machine tối đa 80 ký tự.', { machine: 'length' });
  const at = isoOrNull(input.reading_at, 'reading_at');
  if (at === null) throw invalid('Thiếu reading_at.', { reading_at: 'required' });
  if (Date.parse(at) - now > MAX_AHEAD_MS) throw invalid('reading_at ở tương lai.', { reading_at: 'future' });
  const five = limitInput(input.five_hour, 'five_hour', false);
  const seven = limitInput(input.seven_day, 'seven_day', true);
  const result = await env.DB.prepare(
    `INSERT INTO claude_accounts (account, five_hour_pct, five_hour_resets_at, seven_day_pct, seven_day_resets_at, reading_at, machine, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (account) DO UPDATE SET five_hour_pct = excluded.five_hour_pct, five_hour_resets_at = excluded.five_hour_resets_at,
       seven_day_pct = excluded.seven_day_pct, seven_day_resets_at = excluded.seven_day_resets_at, reading_at = excluded.reading_at,
       machine = excluded.machine, updated_at = excluded.updated_at
     WHERE claude_accounts.reading_at IS NULL OR claude_accounts.reading_at < excluded.reading_at`,
  ).bind(input.account, five.pct, five.resets, seven.pct, seven.resets, at, machine, nowIso()).run();
  if ((result.meta.changes ?? 0) === 0) return { stored: false, reason: 'stale' };
  await handOverLimited(env, input.account, now); // an account over its gate gives its running requests back at once
  return { stored: true };
}

/** The owner names an account and sets its billing (day of month 1-31 and/or a date YYYY-MM-DD; null clears). */
export async function saveClaudeAccount(ctx: Ctx, account: string, body: Record<string, unknown>, now = Date.now()): Promise<AccountView> {
  ownerOnly(ctx);
  if (!isAccount(account)) throw new AppError(404, 'NOT_FOUND', 'Không có tài khoản Claude này.');
  const sets: string[] = [];
  const values: unknown[] = [];
  if ('label' in body) {
    const label = body.label ?? '';
    if (typeof label !== 'string' || label.trim().length > 40) throw invalid('Tên tối đa 40 ký tự.', { label: 'length' });
    sets.push('label'); values.push(label.trim());
  }
  if ('billing_day' in body) {
    const day = body.billing_day;
    if (day !== null && (typeof day !== 'number' || !Number.isInteger(day) || day < 1 || day > 31)) {
      throw invalid('Ngày thanh toán là số từ 1 đến 31.', { billing_day: 'range' });
    }
    sets.push('billing_day'); values.push(day);
  }
  if ('billing_date' in body) {
    const date = body.billing_date === '' ? null : body.billing_date;
    if (date !== null && (typeof date !== 'string' || !validDate(date))) throw invalid('Ngày thanh toán theo dạng YYYY-MM-DD.', { billing_date: 'date' });
    sets.push('billing_date'); values.push(date);
  }
  // Models, projects, organisations and plan (RT-0793) live in the account config settings, not in claude_accounts.
  const config = Object.fromEntries(['models', 'projects', 'prefer', 'orgs', 'plan'].filter((k) => k in body).map((k) => [k, body[k]]));
  if (sets.length === 0 && Object.keys(config).length === 0) throw invalid('Không có gì để lưu.');
  if (Object.keys(config).length > 0) await setAccountConfig(ctx, { account, ...config }, now);
  const at = nowIso();
  if (sets.length > 0) await ctx.env.DB.prepare(
    `INSERT INTO claude_accounts (account, ${sets.join(', ')}, updated_at) VALUES (?, ${sets.map(() => '?').join(', ')}, ?)
     ON CONFLICT (account) DO UPDATE SET ${sets.map((s) => `${s} = excluded.${s}`).join(', ')}, updated_at = excluded.updated_at`,
  ).bind(account, ...values, at).run();
  return view(await withAccountConfig(ctx.env), account, (await rows(ctx.env)).get(account) ?? null, now);
}
