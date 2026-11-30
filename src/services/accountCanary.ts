import { invalid, type Env } from '../env';
import { cloudOff, logCloudOffSkip } from './cloudOff';
import { fireTargets, type AccountName, type FireTarget } from './accountLanes';
import { routineRuntime } from './sessionRuntime';
import { getSetting, setSetting } from './settings';

/**
 * RT-1165 E: canary. After a change to a door or a key the hub wakes one probe session per Claude account (fireText with
 * `canary` set: lead.sh runs its canary check and ends). Each account reports pass or fail; `enforceAllowed` is true only
 * when the latest run has a pass from every account the hub can wake, so a door (Access service token) or key is made
 * mandatory only after all of them got through. Names only, never a value.
 */
const NAME = /^[A-Za-z0-9_.:/ -]{1,60}$/;
const RUN_ID = /^cn-[a-z0-9]{6,20}$/;
/** A run older than this no longer vouches for the doors. */
export const CANARY_TTL_MS = 6 * 3_600_000;
/** A fired canary that has not answered by then counts as failed. */
export const CANARY_GRACE_MS = 45 * 60_000;
const LAST_RUN = 'account_canary_last_run';

export interface CanaryRow { account: string; state: string; missing: string[]; fired_at: string; done_at: string }
export interface CanaryStatus {
  run_id: string; reason: string; started_at: string;
  accounts: CanaryRow[]; waiting: string[];
  verdict: 'none' | 'running' | 'passed' | 'failed'; enforce_allowed: boolean;
}

export async function startCanary(
  env: Env, reason: string, now = Date.now(), wake: (t: FireTarget) => Promise<{ ok: boolean; status?: number }> = (t) => routineRuntime().wake!(t),
): Promise<CanaryStatus> {
  if (await cloudOff(env, now)) { // RT-1312: no cloud routine is woken while cloud dispatch is off
    logCloudOffSkip('canary', { reason: reason.slice(0, 120) });
    throw invalid('Cloud đang tắt nhận việc (RT-1312): không đánh thức canary. Bật lại bằng set_cloud_dispatch off=false rồi chạy lại.');
  }
  const runId = `cn-${now.toString(36)}${Math.floor(Math.random() * 1296).toString(36).padStart(2, '0')}`;
  const at = new Date(now).toISOString();
  const why = reason.trim().slice(0, 120) || 'manual';
  await setSetting(env, LAST_RUN, runId, at); // first: an error halfway must not leave an older passed run as the verdict
  for (const target of fireTargets(env, now)) {
    await env.DB.prepare('INSERT INTO account_canaries (run_id, account, reason, state, fired_at) VALUES (?, ?, ?, ?, ?)')
      .bind(runId, target.name, why, 'fired', at).run();
    if (!target.dispatchToken) { // without it the fire text is empty and the session would take real work
      await env.DB.prepare("UPDATE account_canaries SET state = 'fire_failed', detail = 'no dispatch token', done_at = ? WHERE run_id = ? AND account = ?")
        .bind(at, runId, target.name).run();
      continue;
    }
    const outcome = await wake({ ...target, canary: runId, wakeFor: undefined });
    if (!outcome.ok) {
      await env.DB.prepare("UPDATE account_canaries SET state = 'fire_failed', detail = ?, done_at = ? WHERE run_id = ? AND account = ?")
        .bind(`routine refused the wake (status ${outcome.status ?? 0})`, at, runId, target.name).run();
    }
  }
  return canaryStatus(env, now);
}

/** lead.sh's canary check result for one account: marks that account's fired row of the run. */
export async function recordCanary(
  env: Env, account: AccountName, input: { canary_id?: unknown; ok?: unknown; missing?: unknown }, now = Date.now(),
): Promise<{ stored: boolean }> {
  const runId = String(input.canary_id ?? '');
  if (!RUN_ID.test(runId)) return { stored: false };
  const missing = (Array.isArray(input.missing) ? input.missing : []).map((m) => String(m).trim()).filter((m) => m && NAME.test(m)).slice(0, 10);
  const ok = input.ok === true && missing.length === 0;
  const res = await env.DB.prepare(
    "UPDATE account_canaries SET state = ?, missing = ?, done_at = ? WHERE run_id = ? AND account = ? AND state = 'fired'",
  ).bind(ok ? 'passed' : 'failed', missing.join(','), new Date(now).toISOString(), runId, account).run();
  return { stored: (res.meta?.changes ?? 0) > 0 };
}

export async function canaryStatus(env: Env, now = Date.now()): Promise<CanaryStatus> {
  const runId = await getSetting(env, LAST_RUN);
  const empty: CanaryStatus = { run_id: '', reason: '', started_at: '', accounts: [], waiting: [], verdict: 'none', enforce_allowed: false };
  if (!runId) return empty;
  const { results } = await env.DB.prepare(
    'SELECT account, state, missing, reason, fired_at, done_at FROM account_canaries WHERE run_id = ? ORDER BY account',
  ).bind(runId).all<{ account: string; state: string; missing: string; reason: string; fired_at: string; done_at: string }>();
  if (!results.length) return empty;
  const started = results[0]!.fired_at;
  const late = now - Date.parse(started) >= CANARY_GRACE_MS;
  const accounts: CanaryRow[] = results.map((r) => ({
    account: r.account,
    state: r.state === 'fired' && late ? 'failed' : r.state, // no answer after the grace period is a failure
    missing: r.state === 'fired' && late ? ['no answer'] : r.missing.split(',').filter(Boolean),
    fired_at: r.fired_at, done_at: r.done_at,
  }));
  const wakeable = fireTargets(env, now).map((t) => t.name);
  const waiting = wakeable.filter((name) => !accounts.some((a) => a.account === name)); // an account added after the run was fired
  const failed = accounts.some((a) => a.state === 'failed' || a.state === 'fire_failed');
  const running = accounts.some((a) => a.state === 'fired');
  const fresh = now - Date.parse(started) < CANARY_TTL_MS;
  const passed = !failed && !running && waiting.length === 0 && accounts.length > 0;
  return {
    run_id: runId, reason: results[0]!.reason, started_at: started, accounts, waiting,
    verdict: failed ? 'failed' : passed ? 'passed' : 'running',
    enforce_allowed: passed && fresh,
  };
}

/** True only while the latest canary run passed on every account the hub can wake (and is recent). */
export async function enforceAllowed(env: Env, now = Date.now()): Promise<boolean> {
  return (await canaryStatus(env, now)).enforce_allowed;
}
