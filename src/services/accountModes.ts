import { forbidden, invalid, type Env } from '../env';
import type { Ctx } from './context';
import { ACCOUNT_IDS, accountName, isAccountId, type AccountName } from './accountLanes';
import { getSetting } from './settings';

/**
 * Dispatch mode of a Claude account (RT-0678, ADR 0104). `active` takes work; `paused` takes no new work (no wake, no
 * batch for a session that asks again) while the batch a session is working finishes, until `until` or until the
 * owner sets `active` again. `drain` takes no new work either (the running batch finishes) and stays until set back;
 * `reserve` takes only urgent work, keeping its quota for it (readyTargets). It replaces hand-written `standby_cooldown_*` settings, which the usage-limit cooldown
 * also writes and overwrites.
 */
export type AccountMode = 'active' | 'paused' | 'drain' | 'reserve';
const MODES: readonly AccountMode[] = ['active', 'paused', 'drain', 'reserve'];
export interface ModeState { mode: AccountMode; until: string; reason: string; by: string; at: string }

const keyOf = (name: AccountName): string => `account_mode_${name}`;
const ACTIVE: ModeState = { mode: 'active', until: '', reason: '', by: '', at: '' };

function parse(raw: string): ModeState {
  if (!raw) return ACTIVE;
  try {
    const value = JSON.parse(raw) as Partial<ModeState>;
    return value.mode && MODES.includes(value.mode) && value.mode !== 'active'
      ? { mode: value.mode, until: value.until ?? '', reason: value.reason ?? '', by: value.by ?? '', at: value.at ?? '' }
      : ACTIVE;
  } catch (error) {
    // A mangled value must not silently re-enable a paused account: log it, and treat the account as paused.
    console.error(JSON.stringify({ event: 'account_mode_unreadable', error: String(error).slice(0, 120) }));
    return { ...ACTIVE, mode: 'paused', reason: 'unreadable mode value' };
  }
}

/** The mode in force now: a pause whose `until` has passed counts as active. */
export async function modeOf(env: Env, name: AccountName, now: number): Promise<ModeState> {
  const state = parse(await getSetting(env, keyOf(name)));
  if (state.mode !== 'active' && state.until && Date.parse(state.until) <= now) return ACTIVE;
  return state;
}

export async function isPaused(env: Env, name: AccountName, now: number): Promise<boolean> {
  const { mode } = await modeOf(env, name, now);
  return mode === 'paused' || mode === 'drain';
}

/** Reserve: the account keeps its quota for urgent work. */
export async function isReserve(env: Env, name: AccountName, now: number): Promise<boolean> {
  return (await modeOf(env, name, now)).mode === 'reserve';
}

/** Sets an account's mode (owner, or the iMac AI on the owner's word) and logs the change. */
export async function setAccountMode(ctx: Ctx, input: Record<string, unknown>, now = Date.now()): Promise<ModeState> {
  if (ctx.actor.kind !== 'owner' && ctx.actor.id !== 'agent:imac') throw forbidden('Chỉ chủ dự án (hoặc AI iMac theo lời chủ dự án) đổi chế độ tài khoản.');
  if (!isAccountId(input.account)) throw invalid(`account: một trong ${ACCOUNT_IDS.join(', ')}.`);
  const mode = MODES.find((m) => m === input.mode);
  if (!mode) throw invalid(`mode: một trong ${MODES.join(', ')}.`);
  const until = typeof input.until === 'string' ? input.until.trim() : '';
  if (until && Number.isNaN(Date.parse(until))) throw invalid('until: thời điểm ISO 8601, ví dụ 2026-12-01T00:00:00Z.');
  if (until && Date.parse(until) <= now) throw invalid('until: phải ở tương lai.');
  const reason = String(input.reason ?? '').trim().slice(0, 300);
  if (mode !== 'active' && reason.length < 5) throw invalid('reason: nói vì sao đổi chế độ (ít nhất 5 ký tự).');
  const name = accountName(input.account);
  const at = new Date(now).toISOString();
  const state: ModeState = mode !== 'active'
    ? { mode, until: until ? new Date(until).toISOString() : '', reason, by: ctx.actor.name, at }
    : { ...ACTIVE, by: ctx.actor.name, at };
  await ctx.env.DB.batch([
    ctx.env.DB.prepare(
      `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    ).bind(keyOf(name), JSON.stringify(state), at),
    ctx.env.DB.prepare('INSERT INTO account_mode_log (account, mode, until, reason, set_by, at) VALUES (?, ?, ?, ?, ?, ?)')
      .bind(name, state.mode, state.until, state.mode !== 'active' ? reason : '', ctx.actor.name, at),
  ]);
  console.warn(JSON.stringify({ event: 'account_mode_set', account: name, mode: state.mode, until: state.until, by: ctx.actor.id }));
  return state;
}

/** The modes of every account, for the status views. */
export async function allModes(env: Env, now: number): Promise<Record<string, ModeState>> {
  const out: Record<string, ModeState> = {};
  for (const id of ACCOUNT_IDS) out[accountName(id)] = await modeOf(env, accountName(id), now);
  return out;
}

