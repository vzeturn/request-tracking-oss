import type { Env } from '../env';

/**
 * Live updates (RT-0366, ADR 0062). One Durable Object instance fans every request change out to the open pages over
 * Server-Sent Events. An event says only that a request changed and who changed it: no title, no body. Pages refetch
 * through the normal API, which applies the usual authorisation, so nothing leaks through this channel.
 */
export interface LiveEvent {
  type: 'request.changed';
  request_id: number;
  code: string;
  at: string;
  actor_name: string;
  /** Opaque id of who changed it (liveActorId): lets a page skip its own changes without learning anyone's e-mail. */
  actor_id: string;
}

/**
 * A latency probe (RT-0389): sent only to the streams opened with the same probe id (src/services/liveProbe.ts), never
 * to a real page and never stored, so no page reacts to it and no notification or event row exists for it.
 */
export interface LiveProbe { type: 'probe'; request_id: number; at: string; probe: string }

/** What a publisher sends: the event plus the routing facts the hub filters on (never forwarded to pages). */
export interface LiveEnvelope {
  event: LiveEvent | LiveProbe;
  /** Set for a probe: only subscribers that opened their stream with this id hear it. */
  probe?: string;
  /** Organisation of the request's project. */
  org: string;
  /** An internal change (internal comment): only staff subscribers hear of it. */
  staffOnly: boolean;
}

/** Who listens: org null = staff (every organisation); request null = the list channel (every request in scope). */
export interface LiveFilter { org: string | null; request: number | null }

interface Subscriber extends LiveFilter { writer: WritableStreamDefaultWriter<Uint8Array>; expiry?: ReturnType<typeof setTimeout>; probe?: string }

/** A probe id: hex, chosen by the hub's own probe service; the public /api/live never passes one. */
export const PROBE_RE = /^[0-9a-f]{16,64}$/;

/** The single instance every Worker isolate talks to. */
export const LIVE_NAME = 'live';
export const HEARTBEAT_MS = 25_000;
/** A stream ends after this long; the browser reconnects through the Worker, which checks the session again. */
export const MAX_STREAM_MS = 3_600_000;
/** Chunks a page may leave unread before it is dropped (a tab that stopped reading must not grow the queue forever). */
export const MAX_BACKLOG = 100;

const encoder = new TextEncoder();

/** Whether a subscriber may hear of an event: staff hear everything, others only their organisation's public changes. */
export function deliverable(filter: LiveFilter, envelope: LiveEnvelope): boolean {
  if (filter.org !== null && (envelope.staffOnly || filter.org !== envelope.org)) return false;
  return filter.request === null || filter.request === envelope.event.request_id;
}

/** Parses the subscribe query the Worker built: org '*' = staff; request absent = list channel. */
export function filterOf(url: URL): LiveFilter | null {
  const org = url.searchParams.get('org');
  if (org === null) return null;
  const raw = url.searchParams.get('request');
  const request = raw === null ? null : Number(raw);
  if (request !== null && (!Number.isInteger(request) || request <= 0)) return null;
  return { org: org === '*' ? null : org, request };
}

export const liveStub = (namespace: DurableObjectNamespace): DurableObjectStub => namespace.get(namespace.idFromName(LIVE_NAME));

export class LiveHub {
  private readonly subscribers = new Set<Subscriber>();
  private heartbeat: ReturnType<typeof setInterval> | undefined;
  /** How long one stream lives (MAX_STREAM_MS; tests shorten it). */
  maxStreamMs = MAX_STREAM_MS;

  // The constructor signature is the Durable Object contract; this hub keeps no storage, only open streams.
  constructor(_state: DurableObjectState, _env: Env) {}

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (request.method === 'POST' && url.pathname === '/publish') {
      const envelope = await request.json() as LiveEnvelope;
      return Response.json({ delivered: this.publish(envelope) });
    }
    if (request.method === 'GET' && url.pathname === '/subscribe') {
      const filter = filterOf(url);
      if (!filter) return new Response('bad filter', { status: 400 });
      const probe = url.searchParams.get('probe') ?? undefined;
      if (probe !== undefined && !PROBE_RE.test(probe)) return new Response('bad probe', { status: 400 });
      return this.subscribe(filter, probe);
    }
    return new Response('not found', { status: 404 });
  }

  /** Number of open streams (tests and logs). */
  get size(): number {
    return this.subscribers.size;
  }

  publish(envelope: LiveEnvelope): number {
    const chunk = encoder.encode(`data: ${JSON.stringify(envelope.event)}\n\n`);
    let delivered = 0;
    for (const subscriber of this.subscribers) {
      // A probe reaches only its own streams, and a probe stream hears nothing else.
      if (subscriber.probe !== envelope.probe) continue;
      if (!deliverable(subscriber, envelope)) continue;
      this.write(subscriber, chunk);
      delivered += 1;
    }
    return delivered;
  }

  private subscribe(filter: LiveFilter, probe?: string): Response {
    const stream = new TransformStream<Uint8Array, Uint8Array>();
    const subscriber: Subscriber = { ...filter, writer: stream.writable.getWriter(), ...(probe ? { probe } : {}) };
    this.subscribers.add(subscriber);
    subscriber.expiry = setTimeout(() => this.drop(subscriber, true), this.maxStreamMs);
    // retry: how long the browser waits before reconnecting after the stream drops.
    this.write(subscriber, encoder.encode(': open\nretry: 3000\n\n'));
    this.startHeartbeat();
    return new Response(stream.readable, {
      headers: { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store' },
    });
  }

  private write(subscriber: Subscriber, chunk: Uint8Array): void {
    if ((subscriber.writer.desiredSize ?? 0) < -MAX_BACKLOG) {
      console.warn(JSON.stringify({ event: 'live_slow_reader_dropped', backlog: -(subscriber.writer.desiredSize ?? 0) }));
      this.drop(subscriber);
      return;
    }
    // A write fails once the page has gone away: that is the only disconnect signal a held stream gets.
    subscriber.writer.write(chunk).catch(() => this.drop(subscriber));
  }

  /** Ends a page's stream: `expired` closes it cleanly (the browser reconnects), otherwise it is aborted. */
  private drop(subscriber: Subscriber, expired = false): void {
    if (!this.subscribers.delete(subscriber)) return;
    clearTimeout(subscriber.expiry);
    const ended = expired ? subscriber.writer.close() : subscriber.writer.abort();
    ended.catch((error: unknown) => {
      // Expected when the page already went away; logged so a real failure is still visible.
      console.warn(JSON.stringify({ event: 'live_drop_failed', expired, error: String(error) }));
    });
    if (this.subscribers.size === 0 && this.heartbeat !== undefined) {
      clearInterval(this.heartbeat);
      this.heartbeat = undefined;
    }
  }

  private startHeartbeat(): void {
    if (this.heartbeat !== undefined) return;
    const ping = encoder.encode(': ping\n\n');
    // Keeps proxies from closing an idle stream and finds pages that left without a word.
    this.heartbeat = setInterval(() => { for (const subscriber of this.subscribers) this.write(subscriber, ping); }, HEARTBEAT_MS);
  }
}
