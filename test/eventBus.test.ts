import { afterEach, describe, expect, it, vi } from 'vitest';
import worker from '../src/index';
import type { Env } from '../src/env';
import { setAlertHook } from '../src/services/alertHooks';
import { createRequest } from '../src/services/requests';
import { act, addComment, setWaiting } from '../src/services/workflow';
import { consumeEvents, isDispatchEvent, publishEvent, type DispatchEvent } from '../src/services/eventBus';
import { AGENT, FEATURE, OWNER, PARTNER, ctxOf, testEnv } from './d1';

/** RT-0522 / ADR 0097: the moments that make work ready put one message on the queue; the consumer hands it on. */

function fakeQueue(fail = false) {
  const sent: DispatchEvent[] = [];
  return {
    sent,
    async send(body: DispatchEvent) {
      if (fail) throw new Error('queue down');
      sent.push(body);
    },
    async sendBatch() { throw new Error('not used'); },
  };
}

/** Lets deferred work (ctx.defer, waitUntil) settle. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

afterEach(() => vi.restoreAllMocks());

describe('event producers', () => {
  it('puts an approved event on the queue when a request is approved', async () => {
    const queue = fakeQueue();
    const env = testEnv({ EVENTS: queue } as never);
    const made = await createRequest(ctxOf(env, PARTNER), FEATURE);
    await act(ctxOf(env, OWNER), made.id, 'approve');
    await settle();
    expect(queue.sent).toHaveLength(1);
    expect(queue.sent[0]).toMatchObject({ v: 1, kind: 'approved', request_id: made.id });
    expect(isDispatchEvent(queue.sent[0])).toBe(true);
  });

  it('puts an answered event on the queue when the owner answers what the work waits on', async () => {
    const queue = fakeQueue();
    const env = testEnv({ EVENTS: queue } as never);
    const made = await createRequest(ctxOf(env, PARTNER), FEATURE);
    await act(ctxOf(env, OWNER), made.id, 'approve');
    await act(ctxOf(env, AGENT), made.id, 'start');
    await setWaiting(ctxOf(env, AGENT), made.id, { waiting_on: 'owner', note: 'Chọn máy in nào?', options: ['Máy in bếp', 'Máy in quầy'] });
    await settle();
    queue.sent.length = 0;
    await addComment(ctxOf(env, PARTNER), made.id, { body: 'Bình luận của đối tác, không phải phần đang chờ.' });
    await settle();
    expect(queue.sent).toHaveLength(0); // the wait is on the owner: a partner comment changes nothing
    await addComment(ctxOf(env, OWNER), made.id, { body: 'Máy in bếp.' });
    await settle();
    expect(queue.sent).toEqual([expect.objectContaining({ kind: 'answered', request_id: made.id })]);
  });

  it('works cron-only without the queue binding: the action is unchanged', async () => {
    const env = testEnv();
    expect(await publishEvent(env, 'approved', 1, new Date().toISOString())).toBe('off');
    const made = await createRequest(ctxOf(env, PARTNER), FEATURE);
    await expect(act(ctxOf(env, OWNER), made.id, 'approve')).resolves.toMatchObject({ status: 'approved' });
  });

  it('never fails the approval when the queue refuses, and logs the event name', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const env = testEnv({ EVENTS: fakeQueue(true) } as never);
    const made = await createRequest(ctxOf(env, PARTNER), FEATURE);
    await expect(act(ctxOf(env, OWNER), made.id, 'approve')).resolves.toMatchObject({ status: 'approved' });
    await settle();
    const logged = errors.mock.calls.map((c) => JSON.parse(String(c[0])) as Record<string, unknown>);
    expect(logged).toContainEqual(expect.objectContaining({ event: 'event_publish_failed', name: 'approved', request: made.id }));
  });

  it('puts an incident event on the queue when an alert opens a new incident', async () => {
    const queue = fakeQueue();
    const env = testEnv({ EVENTS: queue } as never);
    const { url } = await setAlertHook(ctxOf(env, AGENT), 'pad-order');
    const pending: Promise<unknown>[] = [];
    const exec = { waitUntil: (work: Promise<unknown>) => { pending.push(work); }, passThroughOnException() {} };
    const post = () => worker.fetch(new Request(url, { method: 'POST', body: JSON.stringify({ content: '**[CRITICAL] DB down**\nchi tiết' }) }), env, exec as never);
    expect((await post()).status).toBe(204);
    await Promise.allSettled(pending);
    expect(queue.sent).toEqual([expect.objectContaining({ kind: 'incident' })]);
    const incident = await env.DB.prepare('SELECT request_id FROM alert_incidents').first<number>('request_id');
    expect(queue.sent[0]!.request_id).toBe(incident);
    // A repeat of the same alert is a comment on the open incident, not a new one: no second event.
    expect((await post()).status).toBe(204);
    await Promise.allSettled(pending);
    expect(queue.sent).toHaveLength(1);
  });
});

describe('consumeEvents', () => {
  function message(body: unknown) {
    const m = { id: 'm1', body, attempts: 1, timestamp: new Date(), acked: 0, retried: 0, ack() { m.acked += 1; }, retry() { m.retried += 1; } };
    return m;
  }
  const batch = (...messages: ReturnType<typeof message>[]) => ({ queue: 'rt-events', messages, ackAll() {}, retryAll() {} }) as never;
  const event: DispatchEvent = { v: 1, kind: 'approved', request_id: 7, at: '2026-11-21T03:00:00.000Z' };
  const bound = (): Env => testEnv({ DISPATCH: {} } as never);

  it('hands a valid event to the coordinator and acks it', async () => {
    const runs: DispatchEvent[] = [];
    const m = message(event);
    await consumeEvents(batch(m), bound(), { run: async (_env, e) => { runs.push(e); return 'fired'; } });
    expect(runs).toEqual([event]);
    expect(m).toMatchObject({ acked: 1, retried: 0 });
  });

  it('acks a malformed message without running anything', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const m = message({ kind: 'approved', request_id: 'x' });
    let ran = false;
    await consumeEvents(batch(m), bound(), { run: async () => { ran = true; return 'fired'; } });
    expect(ran).toBe(false);
    expect(m.acked).toBe(1);
  });

  it('retries the message when the step fails, so a failure is not lost', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const m = message(event);
    await consumeEvents(batch(m), bound(), { run: async () => { throw new Error('coordinator down'); } });
    expect(m).toMatchObject({ acked: 0, retried: 1 });
  });

  it('skips events while the owner paused autonomy, and without a coordinator (cron catches up)', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    let ran = 0;
    const run = async () => { ran += 1; return 'fired'; };
    const paused = bound();
    await paused.DB.prepare("INSERT INTO settings (key, value, updated_at) VALUES ('autonomy_pause', ?, '2026-11-21T00:00:00Z')")
      .bind(JSON.stringify({ paused: true, by: 'owner', at: '2026-11-21T00:00:00Z', reason: 'test' })).run();
    const a = message(event);
    await consumeEvents(batch(a), paused, { run });
    const b = message(event);
    await consumeEvents(batch(b), testEnv(), { run });
    expect(ran).toBe(0);
    expect(a.acked + b.acked).toBe(2);
  });
});
