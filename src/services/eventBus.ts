import type { Env } from '../env';
import { autonomyPause } from './autonomyPause';
import { runEvent } from './dispatchCoordinator';
import { startDrive } from './hubCodeDrive';

/**
 * Event-driven dispatch (RT-0522, ADR 0097). The moments that make work ready for a session (a request approved, the
 * owner or requester answering what a request waits on, a new incident opened) put a message on the `rt-events` queue
 * (binding EVENTS). The Worker's queue handler hands each to the dispatch coordinator, which runs the same step the
 * cron runs (wake the project's waiting session, else fire the standby routine), so the work is handed out in seconds
 * instead of at the next 5-minute cron round. The cron stays as the safety net: with no queue bound, or when a message
 * is lost, the next round dispatches as before.
 *
 * Publishing never fails the user's action: it runs deferred, and a failure is logged as `event_publish_failed` with
 * the event name (the cron catches up).
 */

const EVENT_KINDS = ['approved', 'answered', 'incident'] as const;
export type EventKind = (typeof EVENT_KINDS)[number];

/** A queue message: what happened to which request, and when (the transition time makes the event's key). */
export interface DispatchEvent { v: 1; kind: EventKind; request_id: number; at: string }

export type PublishResult = 'off' | 'sent' | 'failed';

export async function publishEvent(env: Env, kind: EventKind, requestId: number, at: string): Promise<PublishResult> {
  if (!env.EVENTS) return 'off';
  try {
    await env.EVENTS.send({ v: 1, kind, request_id: requestId, at } satisfies DispatchEvent, { contentType: 'json' });
    return 'sent';
  } catch (error) {
    console.error(JSON.stringify({ event: 'event_publish_failed', name: kind, request: requestId, error: String(error) }));
    return 'failed';
  }
}

export function isDispatchEvent(body: unknown): body is DispatchEvent {
  if (!body || typeof body !== 'object') return false;
  const b = body as Record<string, unknown>;
  return b.v === 1 && (EVENT_KINDS as readonly unknown[]).includes(b.kind) && Number.isInteger(b.request_id)
    && (b.request_id as number) > 0 && typeof b.at === 'string' && !Number.isNaN(Date.parse(b.at));
}

export interface ConsumeDeps { run?: (env: Env, event: DispatchEvent) => Promise<string> }

/**
 * The queue handler. A malformed message is acked and logged (retrying it cannot help); a step that fails is retried
 * by the queue (max_retries in wrangler.jsonc), after which the cron's next round still dispatches the request.
 */
export async function consumeEvents(batch: MessageBatch<unknown>, env: Env, deps: ConsumeDeps = {}): Promise<void> {
  const run = deps.run ?? runEvent;
  let paused: boolean | null = null;
  for (const message of batch.messages) {
    const body = message.body;
    if (!isDispatchEvent(body)) {
      console.error(JSON.stringify({ event: 'event_malformed', id: message.id }));
      message.ack();
      continue;
    }
    try {
      // RT-0503: the owner's pause stops event dispatch like it stops the cron's standby fire.
      paused ??= (await autonomyPause(env)).paused;
      if (paused) {
        console.info(JSON.stringify({ event: 'event_skipped', name: body.kind, request: body.request_id, reason: 'paused' }));
        message.ack();
        continue;
      }
      if (!env.DISPATCH) {
        console.warn(JSON.stringify({ event: 'event_skipped', name: body.kind, request: body.request_id, reason: 'no_coordinator' }));
        message.ack();
        continue;
      }
      // RT-1687: an approval starts the code drive at once (within seconds, not at the next 5-minute tick); best effort.
      if (body.kind === 'approved') await startDrive(env, Date.now()).catch((error) => console.warn(JSON.stringify({ event: 'hub_code_drive_kick_failed', error: String(error).slice(0, 200) })));
      const outcome = await run(env, body);
      console.info(JSON.stringify({ event: 'event_dispatched', name: body.kind, request: body.request_id, outcome, attempts: message.attempts }));
      message.ack();
    } catch (error) {
      console.error(JSON.stringify({ event: 'event_dispatch_failed', name: body.kind, request: body.request_id, attempts: message.attempts, error: String(error) }));
      message.retry({ delaySeconds: 10 });
    }
  }
}
