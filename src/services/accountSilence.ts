import type { Env } from '../env';
import { coolDown, fireTargets, type AccountName, type FireTarget } from './accountLanes';
import { loadTuning } from './dispatchTuning';
import { getSetting, setSetting } from './settings';
import { recordSessionLog } from './sessionLogs';

/**
 * Silent account (owner 2026-11-21). The routine endpoint accepts a wake (HTTP 200) even when the account has run out of
 * usage; the woken session then fails at once with a usage-limit error and never asks /mcp/dispatch for work. Without a
 * 429 the hub kept waking that account every round, so the owner saw a stream of failed sessions. Now:
 *  - every wake notes when the account's oldest unanswered wake was (`standby_unanswered_<account>`);
 *  - any dispatch call with that account's token clears it (and the suspect mark);
 *  - wakes left unanswered past SILENT_MS cool the account down like a 429 (ACCOUNT_COOLDOWN_MS) and mark it suspect;
 *  - a suspect account, once its cool-down ends, gets one probe wake and no more until a session of it answers again
 *    (an unanswered probe cools it down again).
 * Meanwhile the other account works every organisation (accountLanes), so nothing stalls.
 */

/** A woken session asks for work within a few minutes (environment setup included); past this the account is out. */
export const SILENT_MS = 15 * 60_000;

const unansweredKey = (name: AccountName): string => `standby_unanswered_${name}`;
/** RT-1332: what the oldest unanswered wake was for, so the silent log names it (`standby_unanswered_kind_<account>`). */
const unansweredKindKey = (name: AccountName): string => `standby_unanswered_kind_${name}`;
const suspectKey = (name: AccountName): string => `standby_suspect_${name}`;

/**
 * RT-0904: every wake of an account in the last hour (`standby_wakes_<account>`, epoch ms). A routine accepts about 30
 * wakes an hour; past that it answers 429 and the account sits out a cool-down, so the hub keeps each account under
 * dispatch_tuning.fires_per_hour instead of running into the limit.
 */
const hourKey = (name: AccountName): string => `standby_wakes_${name}`;
const HOUR_MS = 3600_000;

/** Wakes of `name` in the hour before `now`. */
export async function wakesLastHour(env: Env, name: AccountName, now: number): Promise<number[]> {
  let stored: unknown = [];
  try { stored = JSON.parse((await getSetting(env, hourKey(name))) || '[]'); } catch { stored = []; }
  return (Array.isArray(stored) ? stored : []).filter((t): t is number => typeof t === 'number' && t > now - HOUR_MS && t <= now);
}

/** What a wake was for: a dispatch round or event wake (`work`), or the hourly measure probe to the general routine. */
export type WakeKind = 'work' | 'measure_probe';

/** A wake of `name` went out: count it for the hour, and remember the oldest one no session of the account has answered yet. */
export async function noteWake(env: Env, name: AccountName, now: number, kind: WakeKind = 'work'): Promise<void> {
  const at = new Date(now).toISOString();
  await setSetting(env, hourKey(name), JSON.stringify([...await wakesLastHour(env, name, now), now]), at);
  if (await getSetting(env, unansweredKey(name))) return;
  await setSetting(env, unansweredKey(name), at, at);
  await setSetting(env, unansweredKindKey(name), kind, at);
}

/** A session of `name` called the dispatch door: the account works. */
export async function noteSeen(env: Env, name: AccountName, now: number): Promise<void> {
  const [unanswered, suspect] = await Promise.all([getSetting(env, unansweredKey(name)), getSetting(env, suspectKey(name))]);
  if (!unanswered && !suspect) return;
  const at = new Date(now).toISOString();
  await setSetting(env, unansweredKey(name), '', at);
  await setSetting(env, unansweredKindKey(name), '', at);
  await setSetting(env, suspectKey(name), '', at);
}

/**
 * RT-1332: the silent log line. Every no_callback of 2026-11-26 was an unanswered measure probe whose session never ran
 * lead.sh (no limits push, no dispatch call), so the line names the kind and, for a probe, where to look. Keep paths in
 * the text short: sessionFailures cuts any 24+ character token-like run as a possible secret.
 */
function silentLog(since: string, kind: string, now: number): { detail: string; summary: string } {
  const minutes = Math.round((now - Date.parse(since)) / 60_000);
  const label = kind ? `${kind} wake` : 'wake';
  const detail = `${label} at ${since} unanswered for ${minutes} min; no limits push or dispatch call reached the hub`;
  const base = `Hub: the ${label.replace('_', ' ')} sent at ${since} got no dispatch call within ${SILENT_MS / 60_000} min; the account was cooled down as silent.`;
  if (kind !== 'measure_probe') return { detail, summary: base };
  return {
    detail,
    summary: `${base} The measure probe wakes the account's general routine: check that its saved prompt is the owner-authored routine-prompt.txt in web/public/cloud (an older prompt is denied on its first command) and that the account has usage left.`,
  };
}

/** Cool down every account whose wakes went unanswered past SILENT_MS; returns the accounts cooled this run. */
export async function coolSilentAccounts(env: Env, now: number): Promise<AccountName[]> {
  const cooled: AccountName[] = [];
  for (const target of fireTargets(env)) {
    const since = await getSetting(env, unansweredKey(target.name));
    if (!since || now - Date.parse(since) < SILENT_MS) continue;
    const at = new Date(now).toISOString();
    const kind = (await getSetting(env, unansweredKindKey(target.name))) ?? '';
    await coolDown(env, target, null, now);
    await setSetting(env, unansweredKey(target.name), '', at);
    await setSetting(env, unansweredKindKey(target.name), '', at);
    await setSetting(env, suspectKey(target.name), since, at);
    console.warn(JSON.stringify({ event: 'standby_account_silent', account: target.name, unanswered_since: since, wake_kind: kind }));
    // RT-1304: a session denied on its first command never calls the hub; the silence itself is the log line.
    const log = silentLog(since, kind, now);
    await recordSessionLog(env, target.name, {
      source: 'hub', outcome: 'silent',
      signals: [{ kind: 'no_callback', subject: 'mcp_dispatch', detail: log.detail }],
      summary: log.summary,
    }, now);
    cooled.push(target.name);
  }
  return cooled;
}

/**
 * Wakes `target` may get this round: while suspect one probe, none while that probe is unanswered; else its share; never
 * more than what is left of its hourly allowance (dispatch_tuning.fires_per_hour, RT-0904).
 */
export async function firesFor(env: Env, target: FireTarget, now = Date.now()): Promise<number> {
  const share = !(await getSetting(env, suspectKey(target.name)))
    ? target.fires
    : (await getSetting(env, unansweredKey(target.name))) ? 0 : Math.min(1, target.fires);
  if (share <= 0) return 0;
  const { fires_per_hour: perHour } = await loadTuning(env);
  const used = (await wakesLastHour(env, target.name, now)).length;
  if (used >= perHour) {
    console.warn(JSON.stringify({ event: 'standby_hour_cap', account: target.name, wakes_last_hour: used, fires_per_hour: perHour }));
    return 0;
  }
  return Math.min(share, perHour - used);
}
