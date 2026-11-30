import { runtimeFailure } from '../runtimeErrors';

/**
 * Relays the live hub's SSE stream to the page (RT-1210). When the hub's Durable Object restarts (a deploy, an eviction)
 * its stream fails with "Network connection lost."; the page's EventSource reconnects by itself after `retry: 3000`, so
 * that end is closed cleanly and logged instead of reaching Sentry as an unhandled error. Any other failure still errors
 * the stream.
 */
export function relayLiveStream(upstream: ReadableStream<Uint8Array>): ReadableStream<Uint8Array> {
  const reader = upstream.getReader();
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) controller.close();
        else controller.enqueue(value);
      } catch (error) {
        if (runtimeFailure(error) !== 'connection_lost') throw error;
        console.warn(JSON.stringify({ event: 'live_upstream_lost', error: String(error) }));
        controller.close();
      }
    },
    cancel(reason) {
      return reader.cancel(reason);
    },
  });
}
