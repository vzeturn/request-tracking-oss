import { publishLive } from '../live/publish';
import { raiseOwnerAlert, settleOwnerActions } from './ownerAlerts';
import { ESCALATION, urgencyOf } from './ownerEscalation';
import { requestCode } from '../shared';
import type { Status } from '../shared';
import type { Ctx } from './context';

/**
 * How loud a change is (ADR 0032, notification standard):
 * - action: someone must act now — the owner's phone is pushed;
 * - milestone: a decision or result worth knowing — open pages refresh, nothing is pushed;
 * - routine: work in motion (start, resume, tasks, cost, estimate, schedule) — open pages refresh, nothing is sent.
 */
export type NotifyLevel = 'action' | 'milestone' | 'routine';

export interface NotifyOptions {
  /** Overrides the level the actor and the other options imply. */
  level?: NotifyLevel;
  /** An internal comment: the partner must not see it, so it is never e-mailed. */
  internal?: boolean;
  /** Routine progress (tasks, cost, estimate): same as level 'routine'. */
  progress?: boolean;
  /** The request was just filed: the requester gets a receipt even though they are the one acting. */
  receipt?: boolean;
  /** The work waits for the owner: push their phone even though the team is the one acting. */
  callOwner?: boolean;
}

/** The level a change gets when the caller does not say: what the partner does waits on the owner. */
export function levelOf(ctx: Ctx, options: NotifyOptions): NotifyLevel {
  if (options.level) return options.level;
  if (options.progress) return 'routine';
  return ctx.actor.kind === 'partner' || options.callOwner ? 'action' : 'milestone';
}

async function callOwner(ctx: Ctx, requestId: number, headline: string): Promise<void> {
  const request = await ctx.env.DB.prepare('SELECT title, priority, severity FROM requests WHERE id = ?').bind(requestId)
    .first<{ title: string; priority: string; severity: string | null }>();
  if (!request) return;
  const urgent = ESCALATION[urgencyOf(request.priority, request.severity)].mention;
  await raiseOwnerAlert(ctx.env, {
    playbook: urgent ? 'owner_action_urgent' : 'owner_action',
    title: `${requestCode(requestId)}: ${headline}`,
    detail: request.title,
    requestId,
    // One open call per request: until the owner acts there, a second change does not ring again.
    dedupe: `action:${requestId}`,
  });
}

/**
 * Tells everyone who follows a request that it changed: the owner on their phone (Web Push) and every open page
 * through the live hub (Discord carries only decision cards since ADR 0116). No per-change e-mail any more (owner 2026-11-23: noise). All run after the response and log their own failures, so neither can fail the action that caused them.
 */
export function notify(ctx: Ctx, requestId: number, headline: string, body?: string, options: NotifyOptions = {}): void {
  const level = levelOf(ctx, options);
  // Only an action for the owner rings their phone; everything else only refreshes open pages.
  const ping = level === 'action' && (ctx.actor.kind === 'partner' || options.callOwner === true);
  // RT-0866: the call is an owner alert (read-once toast + push; sound when urgent). When the owner acts on the request
  // themselves, the toasts asking them to act there are finished.
  if (ping) ctx.defer(callOwner(ctx, requestId, headline));
  else if (ctx.actor.kind === 'owner') ctx.defer(settleOwnerActions(ctx.env, requestId));
  // Open pages refetch the request (RT-0366); an internal comment is announced to staff pages only.
  ctx.defer(publishLive(ctx.env, requestId, ctx.actor, options.internal === true));
}
