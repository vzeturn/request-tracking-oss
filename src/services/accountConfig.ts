import { forbidden, invalid, type Env } from '../env';
import type { Ctx } from './context';
import { ACCOUNT_IDS, accountEnv, accountName, isAccountId, type AccountId } from './accountLanes';
import { TUNING_ENV, TUNING_KEY } from './dispatchTuning';
import { getSetting, setSetting } from './settings';
import { startExperiment } from './tuningExperiments';

/**
 * Per-account dispatch configuration (RT-0793, owner 2026-11-23): which models an account runs, which projects or
 * organisations it is dedicated to and its plan. Stored in settings (`account_config_account-<n>`), so the owner changes
 * the assignment without a redeploy; a stored field overrides the ROUTINE_* environment value, an unset one falls back to it.
 */
export interface AccountConfig {
  models?: string[]; projects?: string[]; prefer?: string[]; orgs?: string[]; plan?: string; lean?: string;
  /** RT-0898: sessions at once / wakes per round for this account, until `cap_until` (none = no end); then its plan's share. */
  sessions?: string; fires?: string; cap_until?: string;
}
const KEYS: Record<keyof AccountConfig, string> = {
  models: 'ROUTINE_MODELS', projects: 'ROUTINE_PROJECTS', prefer: 'ROUTINE_PREFER', orgs: 'ROUTINE_ORGS', plan: 'ROUTINE_PLAN', lean: 'ROUTINE_LEAN',
  sessions: 'ROUTINE_SESSIONS', fires: 'ROUTINE_FIRES', cap_until: 'ROUTINE_CAP_UNTIL',
};
const keyOf = (id: AccountId): string => `account_config_${accountName(id)}`;
/** When lean was last switched on for an account (RT-0858), so routine_metrics compares before and after. */
export const leanSinceKey = (account: string): string => `lean_since_${account}`;
const MODELS = ['sonnet', 'opus', 'fable'];
const words = (v: unknown): string[] => (Array.isArray(v) ? v : String(v ?? '').split(','))
  .map((x) => String(x).trim().toLowerCase()).filter(Boolean);

export async function readConfig(env: Env, id: AccountId): Promise<AccountConfig> {
  try { return JSON.parse((await getSetting(env, keyOf(id))) || '{}') as AccountConfig; } catch { return {}; }
}

/** The env with the stored per-account configuration laid over the ROUTINE_* values, and the dispatch tuning (RT-0898). */
export async function withAccountConfig(env: Env): Promise<Env> {
  const over: Record<string, string> = {};
  const tuning = await getSetting(env, TUNING_KEY);
  if (tuning) over[TUNING_ENV] = tuning;
  for (const id of ACCOUNT_IDS) {
    const cfg = await readConfig(env, id);
    for (const field of Object.keys(KEYS) as Array<keyof AccountConfig>) {
      const value = cfg[field];
      if (value === undefined) continue;
      over[id === '1' ? KEYS[field] : `${KEYS[field]}_${id}`] = Array.isArray(value) ? value.join(',') : String(value);
    }
  }
  return Object.keys(over).length ? { ...env, ...over } as Env : env;
}

/** Reads (no fields) or changes one account's configuration; fields given replace, `null` clears back to the environment. */
export async function setAccountConfig(ctx: Ctx, input: Record<string, unknown>, now = Date.now()): Promise<Record<string, unknown>> {
  if (ctx.actor.kind !== 'owner' && ctx.actor.id !== 'agent:imac') throw forbidden('Chỉ chủ dự án (hoặc AI iMac theo lời chủ dự án) đổi cấu hình tài khoản.');
  if (input.account === undefined) {
    const all: Record<string, unknown> = {};
    for (const id of ACCOUNT_IDS) all[accountName(id)] = { stored: await readConfig(ctx.env, id), effective: effective(await withAccountConfig(ctx.env), id) };
    return all;
  }
  if (!isAccountId(input.account)) throw invalid(`account: một trong ${ACCOUNT_IDS.join(', ')}.`);
  const id = input.account;
  const cfg = await readConfig(ctx.env, id);
  const before = { sessions: cfg.sessions, fires: cfg.fires };
  if ('models' in input) {
    const models = words(input.models);
    if (input.models === null) delete cfg.models;
    else if (models.length === 0 || models.some((m) => !MODELS.includes(m))) throw invalid(`models: danh sách trong ${MODELS.join(', ')} (haiku luôn có).`);
    else cfg.models = models;
  }
  for (const field of ['projects', 'prefer', 'orgs'] as const) {
    if (!(field in input)) continue;
    if (input[field] === null) delete cfg[field]; else cfg[field] = words(input[field]);
  }
  if ('plan' in input) {
    if (input.plan === null) delete cfg.plan;
    else if (!['pro', 'max', 'ultra'].includes(String(input.plan))) throw invalid('plan: pro, max hoặc ultra.');
    else cfg.plan = String(input.plan);
  }
  // RT-0898: per-account capacity, optionally until an instant (then the plan's share from the dispatch tuning).
  for (const field of ['sessions', 'fires'] as const) {
    if (!(field in input)) continue;
    const n = input[field];
    if (n === null) delete cfg[field];
    else if (typeof n !== 'number' || !Number.isInteger(n) || n < 0 || n > 50) throw invalid(`${field}: số nguyên 0–50 (null = theo gói).`);
    else cfg[field] = String(n);
  }
  if ('cap_until' in input) {
    const until = input.cap_until;
    if (until === null || until === '') delete cfg.cap_until;
    else if (typeof until !== 'string' || Number.isNaN(Date.parse(until)) || !/(Z|[+-]\d{2}:?\d{2})$/.test(until)) throw invalid('cap_until: thời điểm ISO 8601 có múi giờ (null = không hết hạn).');
    else cfg.cap_until = new Date(Date.parse(until)).toISOString();
  }
  // RT-0858: lean cloud sessions (compact brief + context capsule, lean bootstrap); pilot on account 1.
  let leanOn = false;
  if ('lean' in input) {
    leanOn = input.lean === true && cfg.lean !== '1';
    if (input.lean === null) delete cfg.lean;
    else if (typeof input.lean !== 'boolean') throw invalid('lean: true hoặc false (null = theo môi trường).');
    else cfg.lean = input.lean ? '1' : '0';
  }
  const at = new Date(now).toISOString();
  await ctx.env.DB.prepare(`INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`).bind(keyOf(id), JSON.stringify(cfg), at).run();
  if (leanOn) await setSetting(ctx.env, leanSinceKey(accountName(id)), at, at);
  // RT-1049 (ADR 0136): a new sessions/fires cap is an experiment too: bounded 0-50, expiring with cap_until (else 24 h), put back when the metrics get worse.
  for (const field of ['sessions', 'fires'] as const) {
    const value = cfg[field];
    if (!(field in input) || value === undefined || value === before[field]) continue;
    await startExperiment(ctx.env, {
      knob: `account:${id}:${field}`, value: Number(value), source: ctx.actor.kind === 'owner' ? 'owner' : 'ai', actor: ctx.actor.id, alreadyApplied: true,
      oldValue: before[field] === undefined ? null : Number(before[field]), expiresAt: cfg.cap_until && Date.parse(cfg.cap_until) > now ? cfg.cap_until : undefined, reason: 'set_account_config',
    }, now);
  }
  console.warn(JSON.stringify({ event: 'account_config_set', account: accountName(id), by: ctx.actor.id, config: cfg }));
  return { account: accountName(id), stored: cfg, effective: effective(await withAccountConfig(ctx.env), id) };
}

function effective(env: Env, id: AccountId): Record<string, string | undefined> {
  return Object.fromEntries((Object.values(KEYS)).map((key) => [key, accountEnv(env, key, id)]));
}
