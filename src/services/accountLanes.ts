import { publicUrl } from '../deployment';
import type { Env } from '../env';
import { isPaused, isReserve } from './accountModes';
import { getSetting, setSetting } from './settings';
import { orderBy, orderOf, policyOf } from './dispatchPolicy';
import { DEFAULT_TUNING, loadTuning, tuningOf } from './dispatchTuning';
import { wakesLastHour } from './accountSilence';
import { estimateWithBurn, pickReading, recordCalibration } from './usageEstimate';
import { type ScoreInput, type ScorePart, scoreAccounts } from './dispatchScoring';
import { accountTakes, routesOf, type WorkRoute } from './workRouting';

/**
 * The owner's Claude accounts that run cloud sessions (2026-11-21): each has a plan that sets its capacity, a dispatch
 * token that tells the hub which account a session belongs to, and a lane of organisations it works. With two accounts
 * ready, each works its own lane (ROUTINE_ORGS, ROUTINE_ORGS_2, ...; e.g. the partner and the owner's own organisation); an account alone (the other unset or paused after a
 * usage-limit refusal) works every organisation, so nothing stalls behind a paused account.
 * Accounts 3 and 4 (RT-0659, ADR 0102) are overflow by default (owner 2026-11-23): they take any project; ROUTINE_PROJECTS_<n> can dedicate one to projects again. A dedicated account never takes another project; while it is ready the
 * other accounts leave its projects to it, and take them again when it is paused or held. An account with neither an
 * organisation lane nor projects is overflow and takes any work it has room for. A further account needs only an id.
 */

export { ACCOUNT_IDS, accountIdOf, accountName, isAccountId, type AccountId, type AccountName } from './accountIds';
import { ACCOUNT_IDS, accountIdOf, accountName, isAccountId, type AccountId, type AccountName } from './accountIds';

/** The value of `key` for account `id` (ROUTINE_PLAN, ROUTINE_PLAN_2, ROUTINE_PLAN_3, ...), or undefined. */
export function accountEnv(env: Env, key: string, id: AccountId): string | undefined {
  const value = (env as unknown as Record<string, unknown>)[id === '1' ? key : `${key}_${id}`];
  return typeof value === 'string' ? value : undefined;
}
/** Claude subscription plan of an account; it sets how much cloud work the hub hands that account. */
export type ClaudePlan = 'pro' | 'max' | 'ultra';

/** Default cap of one account (RT-0470: owner's 12/6); the live values per plan are in dispatch_tuning (dispatchTuning.ts). */
export const MAX_CLOUD_SESSIONS = 12;
export const FIRES_PER_ROUND = 6;
/** Per plan by default: Pro gets a small share so it does not burn its usage window in one burst; Ultra double Max. */
export const PLAN_CAPACITY: Record<ClaudePlan, { sessions: number; fires: number }> = DEFAULT_TUNING.plan_capacity;

const count = (value: string | undefined): number | undefined => {
  const n = Number(value);
  return value !== undefined && value !== '' && Number.isInteger(n) && n >= 0 && n <= 50 ? n : undefined;
};
/**
 * Capacity of account `id` at `now` (RT-0898, owner 2026-11-24): its own sessions/fires (set_account_config, env
 * ROUTINE_SESSIONS_<n>/ROUTINE_FIRES_<n>) while before its cap_until (ROUTINE_CAP_UNTIL_<n>, none = no end), else its
 * plan's share in the dispatch tuning. Changed at runtime, no deploy.
 */
export function capacityOf(env: Env, id: AccountId, plan: ClaudePlan, now: number = Date.now()): { sessions: number; fires: number } {
  const tuned = tuningOf(env).plan_capacity[plan];
  const until = accountEnv(env, 'ROUTINE_CAP_UNTIL', id);
  if (until && !(now < Date.parse(until))) return tuned;
  return { sessions: count(accountEnv(env, 'ROUTINE_SESSIONS', id)) ?? tuned.sessions, fires: count(accountEnv(env, 'ROUTINE_FIRES', id)) ?? tuned.fires };
}
/** An account that answered 429 (usage limit) is left alone this long, or as long as its Retry-After says (max 5 h). */
export const ACCOUNT_COOLDOWN_MS = 3600_000;
const MAX_COOLDOWN_MS = 5 * 3600_000;
/**
 * Organisations each account works while another lane account is ready (owner 2026-11-21); ROUTINE_ORGS_<n> sets them
 * per deployment (RT-1541: no organisation is named in code).
 * An empty lane makes the account work every organisation (of its projects, for a dedicated account).
 */
export const DEFAULT_LANES: Record<AccountName, string> = { 'account-1': '', 'account-2': '', 'account-3': '', 'account-4': '' };
/**
 * Projects an account is dedicated to (owner 2026-11-22, RT-0659); ROUTINE_PROJECTS_<n> overrides. Empty: not dedicated.
 */
export const DEFAULT_PROJECTS: Record<AccountName, string> = {
  'account-1': '', 'account-2': '', 'account-3': '', 'account-4': '', // 3 and 4 help every project (owner 2026-11-22, 3 since 2026-11-23)
};
/** Plan of an account whose ROUTINE_PLAN_<n> is unset: Max for accounts 1, 2 and 4, Pro for account 3 (RT-0659; account 4 moved to Max 2026-11-22). */
export const DEFAULT_PLANS: Record<AccountName, ClaudePlan> = {
  'account-1': 'max', 'account-2': 'max', 'account-3': 'pro', 'account-4': 'max',
};

export interface FireTarget {
  name: AccountName; url: string; token: string; plan: ClaudePlan; sessions: number; fires: number;
  /** The toolchain routine `url` wakes (RT-0667, routineFor in toolchains.ts); absent or '' = the account's general routine. */
  toolchain?: string;
  /** The account's CLOUD_DISPATCH_TOKEN, sent in the fire text so one routine prompt serves every account (owner 2026-11-22). */
  dispatchToken?: string;
  /** RT-0860: the request this wake is for; the fire text names it and hands lead.sh its project. */
  wakeFor?: { id: number; project_id: string; github: string; toolchain: string; needs?: string };
  /** RT-0860: the account runs the lean profile (said in the fire text). */
  lean?: boolean;
  /** RT-1165 E: run id of a canary wake: the session only runs lead.sh's canary check and ends. */
  canary?: string;
  /** The hub URL (PUBLIC_URL) the fire text downloads lead.sh from (RT-1541). */
  hub?: string;
}

export function planOf(value: string | undefined, fallback: ClaudePlan = 'max'): ClaudePlan {
  const plan = (value ?? '').trim().toLowerCase();
  return plan === 'pro' || plan === 'max' || plan === 'ultra' ? plan : fallback;
}

/** The routines the hub may wake: every account whose ROUTINE_FIRE_URL_<n> and ROUTINE_FIRE_TOKEN_<n> are both set. */
export function fireTargets(env: Env, now: number = Date.now()): FireTarget[] {
  const targets: FireTarget[] = [];
  for (const id of ACCOUNT_IDS) {
    const url = accountEnv(env, 'ROUTINE_FIRE_URL', id);
    const token = accountEnv(env, 'ROUTINE_FIRE_TOKEN', id);
    if (!url || !token) continue;
    const name = accountName(id);
    const plan = planOf(accountEnv(env, 'ROUTINE_PLAN', id), DEFAULT_PLANS[name]);
    const dispatchToken = accountEnv(env, 'CLOUD_DISPATCH_TOKEN', id);
    targets.push({ name, url, token, plan, hub: publicUrl(env), ...capacityOf(env, id, plan, now), ...(dispatchToken ? { dispatchToken } : {}) });
  }
  return targets;
}

/**
 * Usage gates (owner 2026-11-26, RT-1304): every account stops taking work while its 5-hour window is at 90 % or more,
 * or its weekly window at 98 % or more. Tunable without a deploy through the setting `account_stop_pct`
 * ({"five_hour":90,"weekly":98,"weekly_reserve_hours":0,"defer_pct":0}): weekly_reserve_hours reopens the weekly gate
 * that long before the weekly reset (0 = never), defer_pct holds non-urgent work once every ready account is at that
 * share or more (0 = off; the gates alone decide).
 */
export interface StopPcts { five_hour: number; weekly: number; weekly_reserve_hours: number; defer_pct: number }
export const DEFAULT_STOPS: StopPcts = { five_hour: 90, weekly: 98, weekly_reserve_hours: 0, defer_pct: 0 };
export const STOP_SETTING = 'account_stop_pct';

/** The stored gates over the defaults; a missing, malformed or out-of-range field keeps its default. */
export function parseStops(raw: string): StopPcts {
  let stored: Record<string, unknown> = {};
  try { stored = raw ? JSON.parse(raw) as Record<string, unknown> : {}; } catch { stored = {}; }
  const pick = (key: keyof StopPcts, min: number, max: number): number => {
    const value = stored?.[key];
    return typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max ? value : DEFAULT_STOPS[key];
  };
  return { five_hour: pick('five_hour', 1, 100), weekly: pick('weekly', 1, 100), weekly_reserve_hours: pick('weekly_reserve_hours', 0, 48), defer_pct: pick('defer_pct', 0, 100) };
}
export async function stopPctsOf(env: Env): Promise<StopPcts> {
  return parseStops(await getSetting(env, STOP_SETTING));
}
const FIVE_HOUR_MS = 5 * 3600_000;
const WEEK_MS = 7 * 86400_000;

/** The last reading of an account's limits (claude_accounts, RT-0551). */
export interface LimitReading {
  five_hour_pct: number | null; five_hour_resets_at: string | null;
  seven_day_pct: number | null; seven_day_resets_at: string | null;
  reading_at: string | null;
}
/** Why an account is held back by its usage, and until when it is held (null: until a newer reading). */
export interface LimitHold { reason: 'five_hour' | 'weekly'; pct: number; until: string | null }

/**
 * The usage gate of one reading, or null when the account may be woken. A window that has reset since the reading no
 * longer counts; a window without a reset time counts while the reading is younger than the window itself.
 */
export function limitHold(reading: LimitReading | null, now: number, stops: StopPcts = DEFAULT_STOPS): LimitHold | null {
  if (!reading) return null;
  const readAt = reading.reading_at ? Date.parse(reading.reading_at) : Number.NaN;
  const inWindow = (resetsAt: string | null, length: number): boolean =>
    resetsAt !== null ? Date.parse(resetsAt) > now : Number.isFinite(readAt) && now - readAt < length;
  const five = reading.five_hour_pct;
  if (five !== null && five >= stops.five_hour && inWindow(reading.five_hour_resets_at, FIVE_HOUR_MS)) {
    return { reason: 'five_hour', pct: five, until: reading.five_hour_resets_at };
  }
  const week = reading.seven_day_pct;
  const reset = reading.seven_day_resets_at;
  if (week !== null && week >= stops.weekly && inWindow(reset, WEEK_MS)) {
    if (reset === null) return { reason: 'weekly', pct: week, until: null };
    const reserveFrom = Date.parse(reset) - stops.weekly_reserve_hours * 3600_000;
    if (now < reserveFrom) return { reason: 'weekly', pct: week, until: new Date(reserveFrom).toISOString() };
  }
  return null;
}

/**
 * How much of an account's quota its last reading says is used (RT-0603): the higher of the 5-hour and weekly
 * percentages whose window has not reset since the reading; null without a usable reading.
 */
export function usedShare(reading: LimitReading | null, now: number): number | null {
  if (!reading) return null;
  const readAt = reading.reading_at ? Date.parse(reading.reading_at) : Number.NaN;
  const live = (pct: number | null, resetsAt: string | null, length: number): number | null => {
    if (pct === null) return null;
    const inWindow = resetsAt !== null ? Date.parse(resetsAt) > now : Number.isFinite(readAt) && now - readAt < length;
    return inWindow ? pct : 0;
  };
  const parts = [live(reading.five_hour_pct, reading.five_hour_resets_at, FIVE_HOUR_MS), live(reading.seven_day_pct, reading.seven_day_resets_at, WEEK_MS)]
    .filter((pct): pct is number => pct !== null);
  return parts.length ? Math.max(...parts) : null;
}

export async function readings(env: Env): Promise<Map<AccountName, LimitReading>> {
  const { results } = await env.DB.prepare(
    `SELECT account, five_hour_pct, five_hour_resets_at, seven_day_pct, seven_day_resets_at, reading_at FROM claude_accounts`,
  ).all<LimitReading & { account: string }>();
  const byAccount = new Map<AccountName, LimitReading>();
  for (const row of results) if (isAccountId(row.account)) byAccount.set(accountName(row.account), row);
  return byAccount;
}

/** The usage gate of each hub account from its last reading (accounts without a reading are absent). */
export async function limitHolds(env: Env, now: number): Promise<Map<AccountName, LimitHold>> {
  const holds = new Map<AccountName, LimitHold>();
  const stops = await stopPctsOf(env);
  for (const [account, row] of await readings(env)) {
    const hold = limitHold(row, now, stops);
    if (hold) holds.set(account, hold);
  }
  return holds;
}

/**
 * The accounts not paused after a usage-limit refusal and not held back by their usage gates, the one with the most
 * quota left first (RT-0603): the round's first wake, the runtime probe and the second pass after a 429 go to it.
 * An account without a reading comes after those with one, in configuration order.
 */
export const DEFER_PCT = 85;

/**
 * Silent account (owner 2026-11-22): an account whose limits were not measured within MEASURE_STALE_MS (or never) is
 * treated as unusable: no new work, no lane. The hub asks it to measure and send the reading once per
 * MEASURE_PROBE_GAP_MS (`measureProbe.ts`); the first fresh reading puts it back.
 */
export const MEASURE_STALE_MS = 3600_000;
export const MEASURE_PROBE_GAP_MS = 3600_000;
/** Kill switch: the setting `measure_gate` = 'off' lets accounts without a fresh reading work (default: on). */
export async function silentNow(env: Env, reading: Pick<LimitReading, 'reading_at'> | null, now: number): Promise<boolean> {
  return isSilent(reading, now) && (await getSetting(env, 'measure_gate')) !== 'off';
}
export function isSilent(reading: Pick<LimitReading, 'reading_at'> | null, now: number): boolean {
  const at = reading?.reading_at ? Date.parse(reading.reading_at) : Number.NaN;
  return !Number.isFinite(at) || now - at > MEASURE_STALE_MS;
}

/**
 * The one definition of urgent work (RT-1044): urgent priority, critical or blocker severity, or an incident (RT-0735: a
 * bug of high or urgent priority). The wake threshold (cloudDispatch.wakeGate), the reserve of an account (mode `reserve`
 * and the `scored` policy's reserve_pct) and the deferral all use it. Needs `r` (requests) in scope.
 */
export const URGENT_SQL = `(r.priority = 'urgent' OR COALESCE(r.severity, '') IN ('critical', 'blocker')
  OR (r.type = 'bug' AND r.priority IN ('urgent', 'high')))`;

/** An urgent request nobody holds: its project's organisation and id, for matching it to the accounts that may take it. */
export interface UrgentRequest { id: number; org: string; project: string }

export async function urgentWork(env: Env): Promise<UrgentRequest[]> {
  const { results } = await env.DB.prepare(
    `SELECT r.id, p.org, r.project_id AS project FROM requests r JOIN projects p ON p.id = r.project_id
      WHERE r.status IN ('approved', 'in_progress') AND r.claimed_by = '' AND ${URGENT_SQL} ORDER BY r.id LIMIT 50`,
  ).all<UrgentRequest>();
  return results;
}

/** Urgent work waiting for a session, whichever account could take it (see urgentFor for the per-account question). */
export async function hasUrgentWork(env: Env): Promise<boolean> {
  return (await urgentWork(env)).length > 0;
}

/**
 * Whether urgent work `u` is something account `name` may take: a dedicated account (ROUTINE_PROJECTS) only its projects,
 * and an account only requests whose route needs models it is enabled for. The organisation lane is not checked: which
 * lane an account works depends on which other accounts are ready (laneFor), and this runs while readiness is decided.
 */
export function takesUrgent(env: Env, name: AccountName, u: UrgentRequest, route: WorkRoute | undefined): boolean {
  const projects = projectsOf(env, name);
  if (projects.length > 0 && !projects.includes(u.project)) return false;
  return !route || accountTakes(modelsOf(env, name), route);
}

/** What the decision log shows of one account (RT-1044): ready with its score, or the reason it is out. */
export interface TargetAssessment {
  account: AccountName; ready: boolean; reason?: string; score: number | null; parts?: Record<string, ScorePart>;
}
export interface Assessment { ready: FireTarget[]; accounts: TargetAssessment[]; urgent: boolean }

/**
 * Every account's standing for a wake: `ready` is what readyTargets returns, `accounts` says why each of the others is out
 * (paused, cooldown, silent, limit_hold, reserve_mode, lane_mismatch, reserve, deferred_near_limit, priority_fallback) and
 * gives the ready ones' score. The score is computed for every policy so the log has it; only the `scored` policy orders
 * and drops by it (a lane_mismatch drops under any policy: `needs` names the models the work needs, e.g. a route's).
 */
export async function assessTargets(env: Env, now: number, options: { needs?: readonly string[]; full?: ReadonlySet<string> } = {}): Promise<Assessment> {
  const byAccount = await readings(env);
  const urgentList = await urgentWork(env);
  const routes = await routesOf(env, urgentList.map((u) => u.id));
  const urgent = urgentList.length > 0;
  // RT-1044: urgent work releases the reserve of an account only when that account may take it.
  const urgentFor = (name: AccountName): boolean => urgentList.some((u) => takesUrgent(env, name, u, routes.get(u.id)));
  const tuning = await loadTuning(env);
  const policy = await policyOf(env);
  const stops = await stopPctsOf(env);
  const accounts: TargetAssessment[] = [];
  const out = (account: AccountName, reason: string): void => { accounts.push({ account, ready: false, reason, score: null }); };
  const pool: Array<{ item: FireTarget; used: number | null; weekResetsAt: number | null; key: string; score?: number }> = [];
  const inputs: ScoreInput[] = [];
  for (const target of fireTargets(env)) {
    if (await isPaused(env, target.name, now)) { out(target.name, 'paused'); continue; } // the owner's pause (RT-0678)
    const until = await getSetting(env, `standby_cooldown_${target.name}`);
    if (until && Date.parse(until) > now) { out(target.name, 'cooldown'); continue; }
    const reading = byAccount.get(target.name) ?? null;
    if (await silentNow(env, reading, now)) { out(target.name, 'silent'); continue; } // no fresh measurement: out until it reports (owner 2026-11-22)
    if (limitHold(reading, now, stops)) { out(target.name, 'limit_hold'); continue; }
    if (!urgentFor(target.name) && await isReserve(env, target.name, now)) { out(target.name, 'reserve_mode'); continue; } // reserve: urgent work only (RT-0678)
    const { estimate, burn } = await estimateWithBurn(env, accountIdOf(target.name), target.plan, now);
    const chosen = pickReading(reading, estimate, now);
    const week = chosen.reading?.seven_day_resets_at ? Date.parse(chosen.reading.seven_day_resets_at) : Number.NaN;
    // RT-0939: an account that spent its hourly wakes (firesFor gives it none) counts as full for the order, so the
    // `priority` fallback takes work instead of every account idling until the hour rolls over.
    // RT-1304: so does an account whose session cap is already held (`full`, from the caller that counts live sessions):
    // with the first account at its cap, eight urgent requests waited while the fallback account sat idle.
    const hourFull = options.full?.has(target.name) === true || (await wakesLastHour(env, target.name, now)).length >= tuning.fires_per_hour;
    // an estimate orders, it never holds (RT-0678)
    pool.push({
      item: target, used: hourFull ? 100 : usedShare(chosen.reading, now), weekResetsAt: Number.isFinite(week) ? week : null,
      key: accountIdOf(target.name),
    });
    inputs.push({
      account: target.name, five_hour_pct: chosen.reading?.five_hour_pct ?? null, five_hour_resets_at: chosen.reading?.five_hour_resets_at ?? null,
      seven_day_pct: chosen.reading?.seven_day_pct ?? null, seven_day_resets_at: chosen.reading?.seven_day_resets_at ?? null,
      burn_five_per_hour: burn?.five_per_hour ?? null, burn_week_per_hour: burn?.week_per_hour ?? null,
      models: modelsOf(env, target.name), hour_full: hourFull, urgent: urgentFor(target.name),
    });
  }
  const scores = new Map(scoreAccounts(inputs, tuning, now, { needs: options.needs }).map((s) => [s.account, s]));
  const ready: typeof pool = [];
  for (const entry of pool) {
    const scored = scores.get(entry.item.name);
    const dropped = scored?.excluded === 'lane_mismatch' || (scored?.excluded === 'reserve' && policy === 'scored');
    if (dropped) { accounts.push({ account: entry.item.name, ready: false, reason: scored?.excluded, score: scored?.score ?? null, parts: scored?.parts }); continue; }
    ready.push({ ...entry, score: scored?.score });
    accounts.push({ account: entry.item.name, ready: true, score: scored?.score ?? null, parts: scored?.parts });
  }
  // Every account near its threshold and nothing urgent: defer the rest to the next reset instead of burning the last quota.
  if (stops.defer_pct > 0 && ready.length > 0 && !ready.some((r) => urgentFor(r.item.name)) && ready.every((r) => r.used !== null && r.used >= stops.defer_pct)) {
    console.info(JSON.stringify({ event: 'dispatch_deferred', reason: 'all_accounts_near_threshold', threshold: stops.defer_pct }));
    for (const entry of accounts) if (entry.ready) { entry.ready = false; entry.reason = 'deferred_near_limit'; }
    return { ready: [], accounts, urgent };
  }
  const ordered = orderBy(policy, ready, await orderOf(env), DEFER_PCT);
  for (const entry of accounts) {
    if (entry.ready && !ordered.some((t) => t.name === entry.account)) { entry.ready = false; entry.reason = 'priority_fallback'; }
  }
  return { ready: ordered, accounts, urgent };
}

export async function readyTargets(env: Env, now: number): Promise<FireTarget[]> {
  return (await assessTargets(env, now)).ready;
}

export async function coolDown(env: Env, target: FireTarget, retryAfter: string | null, now: number): Promise<void> {
  const seconds = Number(retryAfter);
  const wait = Number.isFinite(seconds) && seconds > 0 ? Math.min(seconds * 1000, MAX_COOLDOWN_MS) : ACCOUNT_COOLDOWN_MS;
  // A refusal while the account's own reading says the week is spent: rest until that week resets, not hour by hour.
  const reading = (await readings(env)).get(target.name) ?? null;
  const hold = limitHold(reading, now, await stopPctsOf(env));
  const weekEnd = hold?.reason === 'weekly' && reading?.seven_day_resets_at ? Date.parse(reading.seven_day_resets_at) : Number.NaN;
  const until = new Date(Number.isFinite(weekEnd) && weekEnd > now + wait ? weekEnd : now + wait).toISOString();
  await setSetting(env, `standby_cooldown_${target.name}`, until, new Date(now).toISOString());
  await recordCalibration(env, accountIdOf(target.name), target.plan, now).catch((error: unknown) =>
    console.error(JSON.stringify({ event: 'usage_calibration_failed', account: target.name, error: String(error) })));
  console.warn(JSON.stringify({ event: 'standby_account_cooling', account: target.name, plan: target.plan, until }));
}

const list = (raw: string): string[] => raw.split(',').map((item) => item.trim().toLowerCase()).filter(Boolean);

/** Organisations in an account's lane, from its override or DEFAULT_LANES; empty when it has no organisation lane. */
export function laneOf(env: Env, name: AccountName): string[] {
  return list(accountEnv(env, 'ROUTINE_ORGS', accountIdOf(name)) ?? DEFAULT_LANES[name]);
}

/** Projects an account is dedicated to, from ROUTINE_PROJECTS_<n> or DEFAULT_PROJECTS; empty when it is not. */
export function projectsOf(env: Env, name: AccountName): string[] {
  return list(accountEnv(env, 'ROUTINE_PROJECTS', accountIdOf(name)) ?? DEFAULT_PROJECTS[name]);
}
/** Projects an account works first among ordinary work (ROUTINE_PREFER_<n>); it still takes others when idle. */
export function preferOf(env: Env, name: AccountName): string[] {
  return list(accountEnv(env, 'ROUTINE_PREFER', accountIdOf(name)) ?? '');
}
export const isDedicated = (env: Env, name: AccountName): boolean => projectsOf(env, name).length > 0;

/**
 * Models an account runs (RT-0793, owner 2026-11-23): ROUTINE_MODELS_<n> = comma list of sonnet, opus, fable; haiku is
 * always included. The hub hands the account only requests whose route needs nothing outside this list: Sonnet-only never
 * gets Opus work, Fable-only only Fable work. Default: Sonnet for a Pro plan (its quota is small), Sonnet + Opus otherwise.
 */
export function modelsOf(env: Env, name: AccountName): string[] {
  const id = accountIdOf(name);
  const fallback = planOf(accountEnv(env, 'ROUTINE_PLAN', id), DEFAULT_PLANS[name]) === 'pro' ? 'sonnet' : 'sonnet,opus';
  const set = new Set<string>(list(accountEnv(env, 'ROUTINE_MODELS', id) ?? fallback).filter((m) => m === 'sonnet' || m === 'opus' || m === 'fable'));
  set.add('haiku');
  return [...set];
}

/** Lean cloud sessions for this account (RT-0858): ROUTINE_LEAN[_n] = 1/true, or the stored account config. */
export function isLean(env: Env, name: string): boolean {
  const id = name.startsWith('account-') ? name.slice('account-'.length) : '';
  return isAccountId(id) && /^(1|true)$/i.test(accountEnv(env, 'ROUTINE_LEAN', id) ?? '');
}

/** An account without an organisation lane of its own: it works every organisation (of its projects when dedicated). */
export const isOverflow = (env: Env, name: AccountName): boolean => laneOf(env, name).length === 0;

/**
 * Organisations an account works now, or null for all of them: its own lane while another lane account is ready to
 * take the rest; everything while it is the only lane account set up or ready (the others paused). An account without
 * an organisation lane always works everything, and never counts as the one taking another lane's work (RT-0659):
 * with account 1 paused, account 2 takes account 1's organisations too.
 */
export async function laneOrgs(env: Env, name: AccountName, now: number): Promise<string[] | null> {
  if (isOverflow(env, name)) return null;
  const laned = fireTargets(env).filter((target) => !isOverflow(env, target.name));
  if (laned.length < 2) return null;
  const others = (await readyTargets(env, now)).filter((target) => target.name !== name && !isOverflow(env, target.name));
  return others.length === 0 ? null : laneOf(env, name);
}

/**
 * The work an account takes now (RT-0659): `orgs` (null = every organisation), `projects` (null = any project; set =
 * a dedicated account, only these) and `skip`, the projects of the other dedicated accounts that are ready now, which
 * this account leaves to them. A dedicated account that is paused or held is not ready, so its projects fall back to
 * the others and nothing stalls.
 */
export interface Lane {
  /** RT-0793: models the account is enabled for (haiku implied); a request needing another model is left to other accounts. null/absent = any. */
  models?: string[] | null;
  orgs: string[] | null; projects: string[] | null; skip: string[];
  /** RT-0667: a toolchain session (/mcp/dispatch `toolchain`) takes only projects of this toolchain; absent or '' = any. */
  toolchain?: string;
  /** Owner 2026-11-30: projects this account works first among ordinary work (account config `prefer`); it still takes the others when these are idle. */
  prefer?: string[];
}
/** Where an older caller passes only organisations. */
export type LaneFilter = Lane | string[] | null;
export const asLane = (filter: LaneFilter): Lane =>
  filter === null || Array.isArray(filter) ? { orgs: filter, projects: null, skip: [] } : filter;

export async function laneFor(env: Env, name: AccountName, now: number): Promise<Lane> {
  const own = projectsOf(env, name);
  const orgs = await laneOrgs(env, name, now);
  const models = modelsOf(env, name);
  const prefer = preferOf(env, name);
  if (own.length > 0) return { orgs, projects: own, skip: [], models, prefer };
  const skip = new Set<string>();
  for (const target of await readyTargets(env, now)) {
    if (target.name !== name) for (const project of projectsOf(env, target.name)) skip.add(project);
  }
  return { orgs, projects: null, skip: [...skip], models, prefer };
}

/** The lane takes a request of this organisation and project. */
export function inLane(filter: LaneFilter, org: string, project: string): boolean {
  const lane = asLane(filter);
  if (lane.orgs && !lane.orgs.includes(org)) return false;
  if (lane.projects && !lane.projects.includes(project)) return false;
  return !lane.skip.includes(project);
}

/** Two lanes share work: they can both take some request (same organisation and a project neither excludes). */
export function lanesOverlap(a: LaneFilter, b: LaneFilter): boolean {
  const left = asLane(a);
  const right = asLane(b);
  const orgs = left.orgs === null || right.orgs === null || left.orgs.some((org) => right.orgs?.includes(org));
  if (!orgs) return false;
  if (left.projects && right.projects) return left.projects.some((p) => right.projects?.includes(p));
  if (left.projects) return left.projects.some((p) => !right.skip.includes(p));
  if (right.projects) return right.projects.some((p) => !left.skip.includes(p));
  return true;
}

function sameText(a: string, b: string): boolean {
  const left = new TextEncoder().encode(a);
  const right = new TextEncoder().encode(b);
  let diff = left.length ^ right.length;
  for (let i = 0; i < Math.max(left.length, right.length); i++) diff |= (left[i] ?? 0) ^ (right[i] ?? 0);
  return diff === 0;
}

/**
 * The account a dispatch bearer belongs to (CLOUD_DISPATCH_TOKEN: account 1, CLOUD_DISPATCH_TOKEN_<n>: account n), or
 * null. Every configured token is compared in constant time; without account 1's token the door is closed.
 */
export function accountOfToken(env: Env, token: string): AccountName | null {
  if (!token || !env.CLOUD_DISPATCH_TOKEN) return null;
  let found: AccountName | null = null;
  for (const id of ACCOUNT_IDS) {
    const expected = accountEnv(env, 'CLOUD_DISPATCH_TOKEN', id);
    if (expected && sameText(token, expected) && found === null) found = accountName(id);
  }
  return found;
}
