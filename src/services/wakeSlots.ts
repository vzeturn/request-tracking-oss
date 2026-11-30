import type { Env } from '../env';
import type { Candidate } from './cloudDispatch';
import { liveWaiters, WAITER_TAKES } from './cloudWaiters';
import { loadTuning } from './dispatchTuning';

/** Wake gate and wake slots of the cloud dispatch (moved out of cloudDispatch.ts in RT-1532 to keep it under 800 lines). */

/** Why a lane's queue may or may not wake a session (RT-1044). */
export interface WakeGate { open: boolean; reason: string; count: number; urgent: number; unblocker: number; aged: number }

/**
 * Wake threshold (RT-1044, ADR 0125): a lane's queue wakes a session only when it holds at least `minQueue` requests
 * (dispatch_tuning.min_queue_to_wake), or one is urgent (urgent/critical/blocker or an incident), an unblocker, or aged
 * (waiting past dispatch_tuning.aged_minutes: a lone request is held, never starved). A lone ordinary request waits for
 * company, so one session takes the batch instead of a cold session per request.
 */
export function wakeGate(queue: readonly Candidate[], minQueue: number): WakeGate {
  const count = queue.length;
  const urgent = queue.filter((c) => c.urgent === 1).length;
  const unblocker = queue.filter((c) => c.unblocker === 1).length;
  const aged = queue.filter((c) => c.aged === 1).length;
  const reason = count === 0 ? 'no_work' : count >= minQueue ? 'queue' : urgent > 0 ? 'urgent' : unblocker > 0 ? 'unblocker' : aged > 0 ? 'aged' : 'below_threshold';
  return { open: reason !== 'no_work' && reason !== 'below_threshold', reason, count, urgent, unblocker, aged };
}

/**
 * The requests of `queue` (wakeQueue) worth a session each; their count is the number of sessions worth waking. Per
 * project, in queue order: a session waiting on the project takes its next WAITER_TAKES requests itself (cloudWaiters),
 * so those are skipped, and the rest count up to the project's free slots. A wake is for one of these (RT-0667).
 */
export async function wakeSlots(env: Env, now: number, queue: Candidate[]): Promise<Candidate[]> {
  const { sessions_per_project: perProject } = await loadTuning(env);
  const waiting = new Map<string, number>();
  for (const waiter of await liveWaiters(env, now)) waiting.set(waiter.project_id, (waiting.get(waiter.project_id) ?? 0) + 1);
  const seen = new Map<string, number>();
  const slots: Candidate[] = [];
  for (const candidate of queue) {
    const index = seen.get(candidate.project_id) ?? 0;
    seen.set(candidate.project_id, index + 1);
    const waiters = waiting.get(candidate.project_id) ?? 0;
    const taken = waiters * WAITER_TAKES;
    if (candidate.aged === 1 && index >= taken) { slots.push(candidate); continue; } // long-running work first, past the cap
    if (index >= taken && index - taken < perProject - candidate.busy - waiters) slots.push(candidate);
  }
  return slots;
}
