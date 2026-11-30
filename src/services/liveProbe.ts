import type { Env } from '../env';
import { liveStub, type LiveEnvelope, type LiveProbe } from '../live/hub';

/**
 * Live-update latency probe for the acceptance check (RT-0389, for RT-0366 "a change shows on another screen within
 * 3 s"). It opens two independent streams on the live hub the way /api/live does (through the Durable Object, one as
 * staff, one as the request's organisation), publishes one probe event that only those two streams hear, and measures
 * how long each took to receive it. A probe is not a request change: it is never stored, notifies nobody and no page
 * reacts to it (the hub delivers it only to streams opened with its probe id).
 */

export const LATENCY_LIMIT_MS = 3_000;
export const PROBE_TIMEOUT_MS = 8_000;

export interface ProbeLeg { audience: 'staff' | 'organisation'; received: boolean; latency_ms: number | null; pass: boolean }
export interface ProbeResult {
  request: number;
  threshold_ms: number;
  timeout_ms: number;
  /** Time the publish call itself took (Worker to hub). */
  publish_ms: number;
  legs: ProbeLeg[];
  pass: boolean;
}
export type ProbeOutcome = ProbeResult | { missing: 'request' } | { unavailable: 'live' };

export interface ProbeOptions { timeoutMs?: number; thresholdMs?: number }

const hex = (bytes: Uint8Array): string => [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');

/** Resolves with the arrival time of the first data frame carrying `probe`, or null when `deadline` passes first. */
async function waitFor(body: ReadableStream<Uint8Array>, probe: string, deadline: number): Promise<number | null> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  try {
    for (;;) {
      const left = deadline - Date.now();
      if (left <= 0) return null;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const chunk = await Promise.race([
        reader.read(),
        new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), left); }),
      ]);
      clearTimeout(timer);
      if (!chunk || chunk.done) return null;
      buffer += decoder.decode(chunk.value, { stream: true });
      let end: number;
      while ((end = buffer.indexOf('\n\n')) >= 0) {
        const frame = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        const data = frame.split('\n').find((line) => line.startsWith('data: '));
        if (!data) continue;
        const event = JSON.parse(data.slice(6)) as Partial<LiveProbe>;
        if (event.type === 'probe' && event.probe === probe) return Date.now();
      }
    }
  } finally {
    // Closing the reader ends the stream; the hub drops the subscriber on its next write.
    await reader.cancel().catch((error: unknown) => {
      console.warn(JSON.stringify({ event: 'live_probe_cancel_failed', error: String(error) }));
    });
  }
}

export async function liveProbe(env: Env, requestId: number, options: ProbeOptions = {}): Promise<ProbeOutcome> {
  if (!env.LIVE) return { unavailable: 'live' };
  const request = await env.DB.prepare('SELECT p.org FROM requests r JOIN projects p ON p.id = r.project_id WHERE r.id = ?')
    .bind(requestId).first<{ org: string }>();
  if (!request) return { missing: 'request' };
  const timeoutMs = options.timeoutMs ?? PROBE_TIMEOUT_MS;
  const thresholdMs = options.thresholdMs ?? LATENCY_LIMIT_MS;
  const probe = hex(crypto.getRandomValues(new Uint8Array(16)));
  const stub = liveStub(env.LIVE);
  const audiences = [{ audience: 'staff' as const, org: '*' }, { audience: 'organisation' as const, org: request.org }];
  const opened = await Promise.allSettled(audiences.map(async ({ org }) => {
    const query = new URLSearchParams({ org, request: String(requestId), probe });
    const response = await stub.fetch(`https://live/subscribe?${query}`);
    if (!response.ok || !response.body) {
      await response.body?.cancel();
      throw new Error(`live hub answered ${response.status} to a probe stream`);
    }
    return response.body;
  }));
  const failure = opened.find((o): o is PromiseRejectedResult => o.status === 'rejected');
  if (failure) {
    // Close what did open before giving up, so no stream is left on the hub.
    await Promise.all(opened.map((o) => (o.status === 'fulfilled' ? o.value.cancel() : undefined)));
    throw failure.reason;
  }
  const streams = opened.map((o) => (o as PromiseFulfilledResult<ReadableStream<Uint8Array>>).value);
  const startedAt = Date.now();
  const deadline = startedAt + timeoutMs;
  const waits = streams.map((body) => waitFor(body, probe, deadline));
  const envelope: LiveEnvelope = {
    event: { type: 'probe', request_id: requestId, at: new Date(startedAt).toISOString(), probe }, probe, org: request.org, staffOnly: false,
  };
  let published: Response;
  try {
    published = await stub.fetch('https://live/publish', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(envelope) });
  } catch (error) {
    await Promise.allSettled(waits);
    throw error;
  }
  const publishMs = Date.now() - startedAt;
  const arrivals = await Promise.all(waits);
  await published.body?.cancel();
  if (!published.ok) throw new Error(`live hub answered ${published.status} to a probe publish`);
  const legs: ProbeLeg[] = arrivals.map((arrival, index) => {
    const latency = arrival === null ? null : arrival - startedAt;
    return { audience: audiences[index]!.audience, received: arrival !== null, latency_ms: latency, pass: latency !== null && latency <= thresholdMs };
  });
  return { request: requestId, threshold_ms: thresholdMs, timeout_ms: timeoutMs, publish_ms: publishMs, legs, pass: legs.every((leg) => leg.pass) };
}
