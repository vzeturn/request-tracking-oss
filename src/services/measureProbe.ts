import type { Env } from '../env';
import { coolDown, fireTargets, silentNow, MEASURE_PROBE_GAP_MS, readings, type FireTarget } from './accountLanes';
import { isPaused } from './accountModes';
import { noteWake } from './accountSilence';
import { getSetting, setSetting } from './settings';
import { recordWake, type WakeOutcome } from './sessionRuntime';

/**
 * Hourly measurement request (owner 2026-11-22). An account with no fresh limit reading is out of dispatch
 * (`isSilent`); a woken session pushes its reading first thing (lead.sh), so the hub wakes each silent account once per
 * MEASURE_PROBE_GAP_MS to ask it to check and report. A probe nobody answers is cooled down by accountSilence as usual.
 */
const probeKey = (target: FireTarget): string => `measure_probe_${target.name}`;

/**
 * Silent accounts that may be asked now: not paused, last asked over an hour ago. A cool-down does not stop it: an
 * unanswered probe is what cools a silent account, and the owner wants the hourly ask to go on.
 */
export async function dueMeasureProbes(env: Env, now: number): Promise<FireTarget[]> {
  const byAccount = await readings(env);
  const due: FireTarget[] = [];
  for (const target of fireTargets(env)) {
    if (!(await silentNow(env, byAccount.get(target.name) ?? null, now))) continue;
    if (await isPaused(env, target.name, now)) continue;
    const last = await getSetting(env, probeKey(target));
    if (last && now - Date.parse(last) < MEASURE_PROBE_GAP_MS) continue;
    due.push(target);
  }
  return due;
}

/** Wakes each due silent account once; returns the accounts asked. A refused wake is logged and retried next hour. */
export async function askSilentAccounts(env: Env, now: number, wake: (target: FireTarget) => Promise<WakeOutcome>): Promise<string[]> {
  const asked: string[] = [];
  for (const target of await dueMeasureProbes(env, now)) {
    const at = new Date(now).toISOString();
    await setSetting(env, probeKey(target), at, at);
    const outcome = await wake(target);
    await recordWake(env, outcome, now);
    if (outcome.ok) await noteWake(env, target.name, now, 'measure_probe');
    else if (outcome.status === 429) await coolDown(env, target, outcome.retryAfter, now);
    console.warn(JSON.stringify({ event: 'measure_probe', account: target.name, ok: outcome.ok, status: outcome.ok ? 200 : outcome.status }));
    asked.push(target.name);
  }
  return asked;
}
