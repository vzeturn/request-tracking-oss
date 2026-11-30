import { AppError, forbidden, invalid, type Env } from '../env';
import type { Ctx } from './context';
import { getSetting, setSetting } from './settings';

/**
 * One switch that stops the hub's autonomous work at once (RT-0503, NIST AI RMF MANAGE 2.4: a way to supersede or
 * deactivate the AI system). While paused: the dispatcher hands out no cloud work, every cloud pass is refused (a running
 * session stops at its next hub call), the iMac watcher's claim_work is refused (no new local session), and the cron skips the jobs where AI decides or acts on its own (pre-review with
 * auto-approval, held reconsideration, ops agent, acceptance check, auto-accept, standby wake, self-improvement).
 * Measurement, alerts, digests and the health check keep running. Only the owner or the iMac AI on the owner's word flips
 * it; a cloud session cannot (it is the thing being stopped).
 */

const KEY = 'autonomy_pause';

export interface AutonomyPause { paused: boolean; reason: string; by: string; at: string }

/** Cron jobs that act on the AI's own decision; skipped while paused. */
export const PAUSABLE_JOBS = new Set([
  'triage', 'reconsider_held', 'ops_agent', 'accept_check', 'auto_accept', 'acceptance_sweep', 'standby_fire', 'runtime_drill', 'self_improve', 'lessons', 'injection_suite',
  'ai_batches', // RT-1689: stores the lessons of an ended Message Batch and files their fix requests
  'needs_info_sweep', // RT-0553: resumes requests on the AI's reading of the replies
  'scheduled_sweep', // RT-0879: resumes scheduled waits early once the requests they name are finished
  'tuning_propose', // RT-1049: the cron proposes and tries a new dispatch knob (evaluation and revert are not pausable)
  'goal_plan', // RT-0520: files child requests of a goal on the AI's proposal
  'hub_easy', // RT-1512: the hub settles grants, quiet alerts and acceptance re-runs by itself
  'hub_code', // RT-1523: the hub edits a simple docs request on the code runner and opens a pull request
  'hub_ship', // RT-1621: the hub deploys its own merge with the repo gate, verifies and delivers
  'waiting_owner_sweep', // RT-1527: the hub picks the option of a question waiting on the owner
  'model_router', // RT-1526: Haiku readings of the model and effort a request needs
]);

export async function autonomyPause(env: Env): Promise<AutonomyPause> {
  const raw = await getSetting(env, KEY);
  if (!raw) return { paused: false, reason: '', by: '', at: '' };
  try {
    const value = JSON.parse(raw) as Partial<AutonomyPause>;
    return { paused: value.paused === true, reason: String(value.reason ?? ''), by: String(value.by ?? ''), at: String(value.at ?? '') };
  } catch (error) {
    // A broken value must not silently resume autonomy: treat it as paused and say why.
    console.error(JSON.stringify({ event: 'autonomy_pause_unreadable', error: String(error) }));
    return { paused: true, reason: 'Giá trị autonomy_pause hỏng; coi như đang dừng.', by: '', at: '' };
  }
}

export const pausedMessage = (pause: AutonomyPause): string =>
  `Hệ tự hành đang tạm dừng${pause.reason ? `: ${pause.reason}` : ''}. Dừng việc, không commit, không deploy.`;

/** Throws 423 while paused; cloud passes call it on every request. */
export async function assertNotPaused(env: Env): Promise<void> {
  const pause = await autonomyPause(env);
  if (pause.paused) throw new AppError(423, 'AUTONOMY_PAUSED', pausedMessage(pause));
}

export async function setAutonomyPause(ctx: Ctx, input: { paused?: unknown; reason?: unknown }, now = Date.now()): Promise<AutonomyPause> {
  if (ctx.actor.kind !== 'owner' && ctx.actor.id !== 'agent:imac') throw forbidden('Chỉ chủ dự án (hoặc AI iMac theo lời chủ dự án) bật/tắt được.');
  if (typeof input.paused !== 'boolean') return autonomyPause(ctx.env);
  const reason = String(input.reason ?? '').trim().slice(0, 300);
  if (input.paused && reason.length < 5) throw invalid('reason: nói vì sao dừng (ít nhất 5 ký tự).');
  const at = new Date(now).toISOString();
  const value: AutonomyPause = { paused: input.paused, reason: input.paused ? reason : '', by: ctx.actor.name, at };
  await setSetting(ctx.env, KEY, JSON.stringify(value), at);
  console.warn(JSON.stringify({ event: input.paused ? 'autonomy_paused' : 'autonomy_resumed', by: ctx.actor.id, reason }));
  return value;
}
