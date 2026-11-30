import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { relayLiveStream } from '../src/live/relay';

// RT-1210 (Sentry REQUEST-TRACKING-3): a live hub restart ended /api/live with "Network connection lost." as an error.

const encoder = new TextEncoder();

/** A stream that sends `chunk` once, then fails with `error`. */
function failingAfterOne(chunk: string, error: Error): ReadableStream<Uint8Array> {
  let sent = false;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (sent) controller.error(error);
      else { sent = true; controller.enqueue(encoder.encode(chunk)); }
    },
  });
}

let warn: ReturnType<typeof vi.spyOn>;
beforeEach(() => { warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined); });
afterEach(() => warn.mockRestore());

describe('relayLiveStream (RT-1210)', () => {
  it('ends the page stream cleanly when the live hub drops the connection, so the browser just reconnects', async () => {
    const relayed = relayLiveStream(failingAfterOne('data: {"id":1}\n\n', new Error('Network connection lost.')));
    expect(await new Response(relayed).text()).toBe('data: {"id":1}\n\n');
    expect(JSON.parse(String(warn.mock.calls[0]?.[0]))).toMatchObject({ event: 'live_upstream_lost' });
  });

  it('still fails on any other error', async () => {
    const relayed = relayLiveStream(failingAfterOne(': open\n\n', new Error('boom')));
    await expect(new Response(relayed).text()).rejects.toThrow('boom');
    expect(warn).not.toHaveBeenCalled();
  });

  it('passes the stream through and cancels the hub stream when the page leaves', async () => {
    const cancelled: unknown[] = [];
    // An open stream: one ping, then nothing until the page leaves.
    const open = new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(encoder.encode(': ping\n\n')); },
      cancel(reason) { cancelled.push(reason); },
    });
    const reader = relayLiveStream(open).getReader();
    const first = await reader.read();
    expect(new TextDecoder().decode(first.value)).toBe(': ping\n\n');
    await reader.cancel('page closed');
    expect(cancelled).toEqual(['page closed']);
  });
});
