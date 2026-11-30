import type { Env } from '../env';
import { costPolicy, type PolicyMode } from './aiCostPolicy';

/**
 * Pre-wake work check (RT-1532, ADR 0165): right before the hub wakes a cloud session, code asks whether the wake still
 * has work, so a session is not started to find nothing (RT-1530: 29% of sessions ended tied to no request). A wake for
 * a request needs that request to be still waiting (another session, a machine or a waiter may have taken it meanwhile);
 * a standby wake for no request has no work (every slot of the round was woken for already); an event wake for no
 * request needs a free slot in the lane. Lever `idle_check` of setting ai_cost_policy: shadow (default) logs and wakes,
 * on skips, off does not check. The check never blocks a wake by failing: an error is logged and the wake goes ahead.
 */

export interface WakeTarget { source: 'round' | 'event'; account: string; requestId?: number; project?: string }

/** The live answers the check needs; the dispatch passes the real queries (cloudDispatch.workProbe), tests a hand fake. */
export interface WorkProbe {
  stillWaiting(requestId: number, project: string): Promise<boolean>;
  freeSlots(): Promise<number>;
}

export type WorkVerdict =
  | { work: true; reason: 'request_waiting' | 'free_slot' }
  | { work: false; reason: 'no_wake_target' | 'request_taken' | 'no_free_slot' };

export async function checkWork(target: WakeTarget, probe: WorkProbe): Promise<WorkVerdict> {
  if (target.requestId !== undefined) {
    return (await probe.stillWaiting(target.requestId, target.project ?? '')) ? { work: true, reason: 'request_waiting' } : { work: false, reason: 'request_taken' };
  }
  if (target.source === 'round') return { work: false, reason: 'no_wake_target' };
  return (await probe.freeSlots()) > 0 ? { work: true, reason: 'free_slot' } : { work: false, reason: 'no_free_slot' };
}

export interface Precheck { proceed: boolean; work: boolean; reason: string; mode: PolicyMode }

export async function precheckWake(env: Env, now: number, target: WakeTarget, probe: WorkProbe): Promise<Precheck> {
  let mode: PolicyMode = 'shadow';
  try {
    mode = (await costPolicy(env, now)).levers.idle_check;
    if (mode === 'off') return { proceed: true, work: true, reason: 'off', mode };
    const verdict = await checkWork(target, probe);
    const proceed = verdict.work || mode !== 'on';
    if (!verdict.work) {
      console.info(JSON.stringify({ event: proceed ? 'wake_precheck_shadow' : 'wake_skipped_no_work', ...target, reason: verdict.reason }));
    }
    return { proceed, work: verdict.work, reason: verdict.reason, mode };
  } catch (error) {
    console.error(JSON.stringify({ event: 'wake_precheck_failed', ...target, error: String(error).slice(0, 200) }));
    return { proceed: true, work: true, reason: 'check_failed', mode };
  }
}

/** For the wake decision log: what the check found when it found no work; undefined otherwise. */
export const precheckNote = (p: Precheck): string | undefined => (p.work ? undefined : `${p.proceed ? 'would_skip' : 'skipped'}:${p.reason}`);
