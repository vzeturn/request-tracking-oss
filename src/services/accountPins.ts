import type { Ctx } from './context';
import { forbidden, invalid, type Env } from '../env';
import { isAccountId, type AccountName } from './accountLanes';
import { getSetting, setSetting } from './settings';

/**
 * Account pins (owner 2026-11-29): the owner or the hub AI can hand a request to one cloud account on purpose, to measure
 * that account or to keep an account's lane busy. Setting `cloud_account_pins` = JSON `{"<request id>": "account-3"}`.
 * A pinned request is only offered to its account (any other account's session skips it) and is offered first.
 * The pin changes who is offered the request, nothing else: lanes, claims, risk and iMac-only rules still apply.
 */
export const SETTING_ACCOUNT_PINS = 'cloud_account_pins';
const MAX_PINS = 50;

export type Pins = Record<string, AccountName>;

export function parsePins(raw: string): Pins {
  if (!raw.trim()) return {};
  try {
    const value = JSON.parse(raw) as Record<string, unknown> | null;
    const pins: Pins = {};
    for (const [id, account] of Object.entries(value ?? {})) {
      if (/^\d+$/.test(id) && typeof account === 'string' && account.startsWith('account-') && isAccountId(account.slice(8))) pins[id] = account as AccountName;
    }
    return pins;
  } catch (error) {
    console.warn(JSON.stringify({ event: 'cloud_account_pins_unreadable', error: String(error) }));
    return {};
  }
}

export const loadPins = async (env: Env): Promise<Pins> => parsePins(await getSetting(env, SETTING_ACCOUNT_PINS));

/** The candidates a session of `account` may be offered: pins of other accounts dropped, its own pins first (order otherwise kept). */
export function applyPins<T extends { id: number }>(list: readonly T[], pins: Pins, account: string): T[] {
  if (Object.keys(pins).length === 0) return [...list];
  const mine: T[] = [];
  const rest: T[] = [];
  for (const item of list) {
    const pinned = pins[String(item.id)];
    if (!pinned) rest.push(item);
    else if (pinned === account) mine.push(item);
  }
  return [...mine, ...rest];
}

/** Sets (account) or clears (account omitted) the pin of one request; returns the pins in force. */
export async function pinRequest(ctx: Ctx, input: { id?: unknown; account?: unknown }, now = Date.now()): Promise<{ pins: Pins }> {
  if (ctx.actor.kind !== 'owner' && ctx.actor.kind !== 'agent') throw forbidden('Chỉ chủ dự án hoặc AI hub/iMac đổi được.');
  const pins = await loadPins(ctx.env);
  if (input.id === undefined) return { pins };
  const id = Number(input.id);
  if (!Number.isInteger(id) || id <= 0) throw invalid('id: số nguyên dương.');
  const exists = await ctx.env.DB.prepare('SELECT 1 AS ok FROM requests WHERE id = ?').bind(id).first<{ ok: number }>();
  if (!exists) throw invalid(`RT-${id} không tồn tại.`);
  if (input.account === undefined || input.account === null || input.account === '') {
    delete pins[String(id)];
  } else {
    const account = String(input.account);
    const accountId = account.replace(/^account-/, '');
    if (!isAccountId(accountId)) throw invalid('account: account-1 .. account-4.');
    if (Object.keys(pins).length >= MAX_PINS && !pins[String(id)]) throw invalid(`Tối đa ${MAX_PINS} yêu cầu được ghim cùng lúc.`);
    pins[String(id)] = `account-${accountId}` as AccountName;
  }
  await setSetting(ctx.env, SETTING_ACCOUNT_PINS, JSON.stringify(pins), new Date(now).toISOString());
  console.info(JSON.stringify({ event: 'cloud_account_pin_changed', by: ctx.actor.id, request: id, account: pins[String(id)] ?? null }));
  return { pins };
}

/** After a request is delivered or closed its pin is no longer needed. */
export async function clearPin(env: Env, id: number, now = Date.now()): Promise<void> {
  const pins = await loadPins(env);
  if (!pins[String(id)]) return;
  delete pins[String(id)];
  await setSetting(env, SETTING_ACCOUNT_PINS, JSON.stringify(pins), new Date(now).toISOString());
}
