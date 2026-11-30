import { describe, expect, it, vi } from 'vitest';
import type { Env } from '../src/env';
import { LiveHub } from '../src/live/hub';
import { INSPECT_TOOLS, callInspectTool } from '../src/mcp/inspect';
import { liveProbe } from '../src/services/liveProbe';
import { createRequest } from '../src/services/requests';
import { FEATURE, PARTNER, ctxOf, testEnv } from './d1';

/** RT-0389: push_status and live_latency of the inspection console. */

type Raw = { exec: (sql: string) => void; prepare: (sql: string) => { all: (...a: unknown[]) => unknown[] } };
const raw = (env: Env): Raw => (env.DB as unknown as { raw: Raw }).raw;
const body = (result: unknown) => JSON.parse((result as { content: { text: string }[] }).content[0]!.text);
const reads = (env: Env) => raw(env).prepare('SELECT request_id, tool FROM inspect_reads ORDER BY id').all();

function liveBinding(hub = new LiveHub({} as DurableObjectState, {} as Env)) {
  const namespace = {
    idFromName: () => ({}) as DurableObjectId,
    get: () => ({ fetch: (input: string, init?: RequestInit) => hub.fetch(new Request(input, init)) }),
  } as unknown as DurableObjectNamespace;
  return { hub, namespace };
}

describe('push_status', () => {
  it('counts subscriptions without exposing endpoints, keys or e-mails', async () => {
    const env = testEnv();
    const now = new Date().toISOString();
    raw(env).exec(`INSERT INTO users (email, name, org, role, active, test_account, created_at) VALUES ('shot@test.rt.hubsite.example', 'T', 'acme', 'partner', 1, 1, '${now}')`);
    raw(env).exec(`INSERT INTO push_subscriptions (user_email, endpoint, p256dh, auth, created_at, last_ok_at) VALUES
      ('an@acme.example', 'https://push.example/secret-endpoint-1', 'KEYA', 'AUTHA', '${now}', '${now}'),
      ('an@acme.example', 'https://push.example/secret-endpoint-2', 'KEYB', 'AUTHB', '${now}', ''),
      ('shot@test.rt.hubsite.example', 'https://push.example/secret-endpoint-3', 'KEYC', 'AUTHC', '${now}', '2020-01-01T00:00:00.000Z')`);
    const text = JSON.stringify(body(await callInspectTool(env, 'push_status', {})));
    const result = JSON.parse(text);
    expect(result.server_keys).toBe('missing');
    expect(result.all_accounts).toMatchObject({ subscriptions: 3, reached_ok: 2, never_ok: 1, reached_last_24h: 1, newest_ok_at: now, oldest_ok_at: '2020-01-01T00:00:00.000Z' });
    expect(result.test_accounts).toMatchObject({ subscriptions: 1, reached_ok: 1, never_ok: 0, reached_last_24h: 0 });
    for (const secret of ['secret-endpoint', 'KEYA', 'AUTHA', 'an@acme.example', 'shot@test']) expect(text).not.toContain(secret);
    expect(reads(env)).toEqual([{ request_id: 0, tool: 'push_status' }]);
  });

  it('reports zeros when nobody subscribed', async () => {
    const env = testEnv();
    expect(body(await callInspectTool(env, 'push_status', {})).all_accounts).toMatchObject({ subscriptions: 0, reached_ok: 0, never_ok: 0 });
  });
});

describe('live_latency', () => {
  it('is offered with push_status', () => {
    expect(INSPECT_TOOLS.map((t) => t.name)).toEqual(expect.arrayContaining(['push_status', 'live_latency']));
  });

  it('measures both streams, stores nothing and leaves no stream open', async () => {
    const live = liveBinding();
    const env = testEnv({ LIVE: live.namespace });
    const made = await createRequest(ctxOf(env, PARTNER), FEATURE);
    const before = { events: raw(env).prepare('SELECT COUNT(*) AS n FROM events').all(), requests: raw(env).prepare('SELECT updated_at FROM requests').all() };
    const result = body(await callInspectTool(env, 'live_latency', { id: `RT-${made.id}` }));
    expect(result).toMatchObject({ request: made.id, threshold_ms: 3000, pass: true });
    expect(result.legs.map((l: { audience: string }) => l.audience)).toEqual(['staff', 'organisation']);
    for (const leg of result.legs) expect(leg).toMatchObject({ received: true, pass: true, latency_ms: expect.any(Number) });
    expect(raw(env).prepare('SELECT COUNT(*) AS n FROM events').all()).toEqual(before.events);
    expect(raw(env).prepare('SELECT updated_at FROM requests').all()).toEqual(before.requests);
    expect(reads(env)).toEqual([{ request_id: made.id, tool: 'live_latency' }]);
  });

  it('does not reach a real page and a real change does not reach a probe stream', async () => {
    const live = liveBinding();
    const env = testEnv({ LIVE: live.namespace });
    const made = await createRequest(ctxOf(env, PARTNER), FEATURE);
    const page = await live.namespace.get({} as DurableObjectId).fetch(`https://live/subscribe?org=*&request=${made.id}`);
    const event = { type: 'request.changed' as const, request_id: made.id, code: 'RT-0001', at: '2026-11-20T00:00:00.000Z', actor_name: 'AI', actor_id: 'x' };
    expect(live.hub.publish({ event, org: 'acme', staffOnly: false })).toBe(1);
    const pending = liveProbe(env, made.id, { timeoutMs: 300 });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(live.hub.publish({ event, org: 'acme', staffOnly: false })).toBe(1);
    await pending;
    // The page stream got the two real events only: read what is queued and look for a probe frame.
    const reader = page.body!.getReader();
    let seen = '';
    const deadline = Date.now() + 100;
    while (Date.now() < deadline) {
      const chunk = await Promise.race([reader.read(), new Promise<null>((r) => setTimeout(() => r(null), 50))]);
      if (!chunk || chunk.done) break;
      seen += new TextDecoder().decode(chunk.value);
    }
    await reader.cancel();
    expect(seen).toContain('request.changed');
    expect(seen).not.toContain('probe');
  });

  it('reports a stream that never receives the probe as received=false after the timeout', async () => {
    const live = liveBinding();
    // A hub that swallows probes: publish says delivered but nothing is written.
    vi.spyOn(live.hub, 'publish').mockReturnValue(0);
    const env = testEnv({ LIVE: live.namespace });
    const made = await createRequest(ctxOf(env, PARTNER), FEATURE);
    const result = await liveProbe(env, made.id, { timeoutMs: 150 });
    expect(result).toMatchObject({ pass: false, legs: [{ received: false, latency_ms: null, pass: false }, { received: false, latency_ms: null, pass: false }] });
  });

  it('fails the leg when it arrives later than the threshold', async () => {
    const live = liveBinding();
    const env = testEnv({ LIVE: live.namespace });
    const made = await createRequest(ctxOf(env, PARTNER), FEATURE);
    const result = await liveProbe(env, made.id, { thresholdMs: -1 });
    expect(result).toMatchObject({ pass: false, legs: [{ received: true, pass: false }, { received: true, pass: false }] });
  });

  it('answers INVALID, NOT_FOUND, UNAVAILABLE and PROBE_FAILED', async () => {
    const live = liveBinding();
    const env = testEnv({ LIVE: live.namespace });
    expect(body(await callInspectTool(env, 'live_latency', {})).code).toBe('INVALID');
    expect(body(await callInspectTool(env, 'live_latency', { id: '99999' })).code).toBe('NOT_FOUND');
    const made = await createRequest(ctxOf(env, PARTNER), FEATURE);
    expect(body(await callInspectTool(testEnv(), 'live_latency', { id: String(made.id) })).code).toBe('UNAVAILABLE');
    const down = testEnv({ LIVE: { idFromName: () => ({}), get: () => ({ fetch: async () => new Response('no', { status: 503 }) }) } as unknown as DurableObjectNamespace });
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const owner = await createRequest(ctxOf(down, PARTNER), FEATURE);
    expect(body(await callInspectTool(down, 'live_latency', { id: String(owner.id) })).code).toBe('PROBE_FAILED');
    expect(spy.mock.calls.some(([line]) => String(line).includes('live_probe_failed'))).toBe(true);
    spy.mockRestore();
  });
});

describe('live_latency stream cleanup', () => {
  it('cancels the stream that did open when the other subscribe fails', async () => {
    const hub = new LiveHub({} as DurableObjectState, {} as Env);
    let calls = 0;
    const namespace = {
      idFromName: () => ({}) as DurableObjectId,
      get: () => ({ fetch: async (input: string, init?: RequestInit) => (input.includes('subscribe') && ++calls === 2 ? new Response('no', { status: 503 }) : hub.fetch(new Request(input, init))) }),
    } as unknown as DurableObjectNamespace;
    const env = testEnv({ LIVE: namespace });
    const made = await createRequest(ctxOf(env, PARTNER), FEATURE);
    await expect(liveProbe(env, made.id)).rejects.toThrow('503');
    // The opened stream was cancelled: the next write drops it.
    hub.publish({ event: { type: 'probe', request_id: made.id, at: 'x', probe: 'p' }, org: 'acme', staffOnly: false });
    await new Promise((r) => setTimeout(r, 20));
    expect(hub.size).toBe(0);
  });
});

