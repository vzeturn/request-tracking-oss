import type { Actor, Env } from '../env';
import { requestCode } from '../shared';
import { liveStub, type LiveEnvelope } from './hub';

/** The name a page shows ("… vừa cập nhật"): the coding agent and the hub's AI assistants are simply "AI". */
export const liveActorName = (actor: Actor): string => (actor.kind === 'agent' || actor.id.startsWith('ai:') ? 'AI' : actor.name);

/**
 * Opaque, stable id of an actor for live events: the first 16 hex of SHA-256('rt-live:' + id). A page computes the same
 * from its own e-mail to recognise its own changes; nobody else's e-mail travels with the event.
 */
export async function liveActorId(id: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`rt-live:${id.toLowerCase()}`));
  return [...new Uint8Array(digest)].slice(0, 8).map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

/**
 * Tells the live hub that a request changed (RT-0366). Runs after the response; a failure is logged, never thrown,
 * because a page that misses an event still sees the change on its next load.
 */
export async function publishLive(env: Env, requestId: number, actor: Actor, staffOnly: boolean): Promise<void> {
  if (!env.LIVE) return;
  try {
    const row = await env.DB.prepare('SELECT p.org FROM requests r JOIN projects p ON p.id = r.project_id WHERE r.id = ?')
      .bind(requestId).first<{ org: string }>();
    if (!row) return;
    const envelope: LiveEnvelope = {
      event: { type: 'request.changed', request_id: requestId, code: requestCode(requestId), at: new Date().toISOString(), actor_name: liveActorName(actor), actor_id: await liveActorId(actor.id) },
      org: row.org,
      staffOnly,
    };
    const response = await liveStub(env.LIVE).fetch('https://live/publish', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(envelope),
    });
    if (!response.ok) throw new Error(`live hub answered ${response.status}`);
  } catch (error) {
    console.error(JSON.stringify({ event: 'live_publish_failed', requestId, error: String(error) }));
  }
}
