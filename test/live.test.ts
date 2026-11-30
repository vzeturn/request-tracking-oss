import { describe, expect, it, vi } from 'vitest';
import { app } from '../src/index';
import { LiveHub, MAX_BACKLOG, deliverable, filterOf, type LiveEnvelope } from '../src/live/hub';
import { liveActorId } from '../src/live/publish';
import { runTriage } from '../src/services/triage';
import type { Triager } from '../src/ai/triager';
import type { TriageVerdict } from '../src/shared';
import { createRequest } from '../src/services/requests';
import { act, addComment } from '../src/services/workflow';
import type { Actor, Env } from '../src/env';
import type { Ctx } from '../src/services/context';
import { AGENT, FEATURE, OWNER, PARTNER, testEnv } from './d1';

/** A LIVE binding backed by one real LiveHub, the way every isolate reaches the single named instance. */
function liveBinding() {
  const hub = new LiveHub({} as DurableObjectState, {} as Env);
  const names: string[] = [];
  const namespace = {
    idFromName: (name: string) => { names.push(name); return { name } as unknown as DurableObjectId; },
    get: () => ({ fetch: (input: string, init?: RequestInit) => hub.fetch(new Request(input, init)) }),
  } as unknown as DurableObjectNamespace;
  return { hub, names, namespace };
}

/** Reads SSE frames from a stream until `count` data events arrived or the time runs out. */
async function readEvents(body: ReadableStream<Uint8Array>, count: number, ms = 200): Promise<Record<string, unknown>[]> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  const events: Record<string, unknown>[] = [];
  let buffer = '';
  const deadline = Date.now() + ms;
  while (events.length < count && Date.now() < deadline) {
    const chunk = await Promise.race([reader.read(), new Promise<null>((resolve) => setTimeout(() => resolve(null), deadline - Date.now()))]);
    if (!chunk || chunk.done) break;
    buffer += decoder.decode(chunk.value, { stream: true });
    let end: number;
    while ((end = buffer.indexOf('\n\n')) >= 0) {
      const frame = buffer.slice(0, end);
      buffer = buffer.slice(end + 2);
      const data = frame.split('\n').find((line) => line.startsWith('data: '));
      if (data) events.push(JSON.parse(data.slice(6)) as Record<string, unknown>);
    }
  }
  reader.releaseLock();
  return events;
}

function setup() {
  const live = liveBinding();
  const env = testEnv({ LIVE: live.namespace, ENVIRONMENT: 'dev', DEV_USER_EMAIL: 'owner@example.com', TRIAGE_AUTO_APPROVE: '0' });
  (env.DB as unknown as { raw: { exec: (sql: string) => void } }).raw.exec(
    `INSERT INTO users (email, name, org, role, active, created_at) VALUES
       ('owner@example.com', 'Chủ dự án', 'sr', 'owner', 1, '2026-11-01T00:00:00.000Z'),
       ('an@acme.example', 'An (Acme)', 'acme', 'partner', 1, '2026-11-01T00:00:00.000Z'),
       ('khach@other.vn', 'Khách', 'other', 'partner', 1, '2026-11-01T00:00:00.000Z')`,
  );
  const pending: Promise<unknown>[] = [];
  const as = (actor: Actor): Ctx => ({ env, actor, defer: (work) => { pending.push(work); } });
  const settle = async () => { await Promise.all(pending.splice(0)); };
  const subscribe = (email: string, query = '') => app.fetch(
    new Request(`https://rt.test/api/live${query}`, { headers: { 'X-Dev-User': email } }), env,
    { waitUntil: (work: Promise<unknown>) => { pending.push(work); }, passThroughOnException: () => undefined } as unknown as ExecutionContext,
  );
  return { env, live, as, settle, subscribe };
}

describe('live hub filtering', () => {
  const envelope = (org: string, staffOnly = false, request = 7): LiveEnvelope => ({
    event: { type: 'request.changed', request_id: request, code: 'RT-0007', at: '2026-11-20T00:00:00.000Z', actor_name: 'AI', actor_id: 'x' }, org, staffOnly,
  });
  it('lets staff hear every organisation and partners only their own public changes', () => {
    expect(deliverable({ org: null, request: null }, envelope('acme', true))).toBe(true);
    expect(deliverable({ org: 'acme', request: null }, envelope('acme'))).toBe(true);
    expect(deliverable({ org: 'acme', request: null }, envelope('acme', true))).toBe(false);
    expect(deliverable({ org: 'other', request: null }, envelope('acme'))).toBe(false);
    expect(deliverable({ org: 'acme', request: 8 }, envelope('acme'))).toBe(false);
    expect(deliverable({ org: 'acme', request: 7 }, envelope('acme'))).toBe(true);
  });
  it('rejects a malformed subscribe query', () => {
    expect(filterOf(new URL('https://live/subscribe'))).toBeNull();
    expect(filterOf(new URL('https://live/subscribe?org=a&request=x'))).toBeNull();
    expect(filterOf(new URL('https://live/subscribe?org=*'))).toEqual({ org: null, request: null });
  });
});

describe('live updates', () => {
  it('publishes from notify to the hub without titles or bodies, and only to the right organisation', async () => {
    const { as, settle, subscribe, live } = setup();
    const made = await createRequest(as(PARTNER), FEATURE);
    await act(as(OWNER), made.id, 'approve');
    await settle();

    const partner = await subscribe('an@acme.example', `?request=${made.id}`);
    const outsider = await subscribe('khach@other.vn');
    const owner = await subscribe('owner@example.com');
    expect(partner.status).toBe(200);
    expect(partner.headers.get('content-type')).toContain('text/event-stream');
    expect(live.hub.size).toBe(3);
    expect(live.names.every((name) => name === 'live')).toBe(true);

    await addComment(as(AGENT), made.id, { body: 'Đang làm phần in phiếu.' });
    await settle();

    const [toPartner] = await readEvents(partner.body!, 1);
    expect(toPartner).toEqual({ type: 'request.changed', request_id: made.id, code: `RT-${String(made.id).padStart(4, '0')}`, at: expect.any(String), actor_name: 'AI', actor_id: await liveActorId('agent:imac') });
    expect(JSON.stringify(toPartner)).not.toContain('in phiếu');
    expect(await readEvents(owner.body!, 1)).toHaveLength(1);
    expect(await readEvents(outsider.body!, 1)).toHaveLength(0);
  });

  it('keeps internal comments to staff pages', async () => {
    const { as, settle, subscribe } = setup();
    const made = await createRequest(as(PARTNER), FEATURE);
    await settle();
    const partner = await subscribe('an@acme.example');
    const owner = await subscribe('owner@example.com', `?request=${made.id}`);
    await addComment(as(OWNER), made.id, { body: 'Nội bộ.', internal: true });
    await settle();
    expect(await readEvents(owner.body!, 1)).toHaveLength(1);
    expect(await readEvents(partner.body!, 1)).toHaveLength(0);
  });

  it('refuses a request of another organisation and anyone signed out', async () => {
    const { as, settle, subscribe, env } = setup();
    const made = await createRequest(as(PARTNER), FEATURE);
    await settle();
    expect((await subscribe('khach@other.vn', `?request=${made.id}`)).status).toBe(404);
    const signedOut = await app.fetch(new Request('https://rt.test/api/live'), { ...env, ENVIRONMENT: 'production' });
    expect(signedOut.status).toBe(401);
  });

  it('logs a failed publish and the action still succeeds', async () => {
    const { env, as, settle } = setup();
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    env.LIVE = { idFromName: () => ({}), get: () => ({ fetch: async () => { throw new Error('hub down'); } }) } as unknown as DurableObjectNamespace;
    const made = await createRequest(as(PARTNER), FEATURE);
    await settle();
    expect(made.id).toBeGreaterThan(0);
    expect(spy.mock.calls.some(([line]) => String(line).includes('live_publish_failed'))).toBe(true);
    spy.mockRestore();
  });

  it('drops a page that went away', async () => {
    const { subscribe, live } = setup();
    const page = await subscribe('owner@example.com');
    expect(live.hub.size).toBe(1);
    await page.body!.cancel();
    live.hub.publish({ event: { type: 'request.changed', request_id: 1, code: 'RT-0001', at: '', actor_name: 'AI', actor_id: 'x' }, org: 'acme', staffOnly: false });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(live.hub.size).toBe(0);
  });

  it('drops a page that stopped reading instead of queueing for it forever', async () => {
    const { subscribe, live } = setup();
    await subscribe('owner@example.com');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const event = { event: { type: 'request.changed' as const, request_id: 1, code: 'RT-0001', at: '', actor_name: 'AI', actor_id: 'x' }, org: 'acme', staffOnly: false };
    for (let i = 0; i < MAX_BACKLOG + 5; i += 1) live.hub.publish(event);
    expect(live.hub.size).toBe(0);
    expect(warn.mock.calls.some(([line]) => String(line).includes('live_slow_reader_dropped'))).toBe(true);
    warn.mockRestore();
  });

  it('ends a stream after its lifetime so the page reconnects and signs in again', async () => {
    const { subscribe, live } = setup();
    live.hub.maxStreamMs = 20;
    const page = await subscribe('owner@example.com');
    const reader = page.body!.getReader();
    let done = false;
    const deadline = Date.now() + 1000;
    while (!done && Date.now() < deadline) done = (await reader.read()).done;
    expect(done).toBe(true);
    expect(live.hub.size).toBe(0);
  });
});

describe('live updates from the AI pre-review', () => {
  const VERDICT: TriageVerdict = {
    summary: 'Bếp cần phiếu riêng cho từng món.', completeness: 'ready', questions: [],
    suggested_type: 'bug', suggested_priority: 'high', suggested_severity: 'major', tier: 'standard', estimate_hours: 3, related: [],
    risks: '', recommendation: 'approve', reason: 'Rõ ràng.', duplicate_of: null, covers_more: false, compliance: 'ok', compliance_note: '',
    quick_answers: [], proposed_title: 'In phiếu món', proposed_description: 'In phiếu món.', proposed_criteria: ['Hai món, hai phiếu'], handling: 'code',
  };
  it('tells the requester\'s open page that the AI read and classified the request', async () => {
    const { as, settle, subscribe } = setup();
    const made = await createRequest(as(PARTNER), FEATURE);
    await settle();
    const partner = await subscribe('an@acme.example', `?request=${made.id}`);
    const triager: Triager = async () => ({ verdict: VERDICT, model: 'fake', inputTokens: 10, outputTokens: 10, costUsd: 0.01 });
    expect(await runTriage(as(OWNER).env, Date.now(), triager, async () => undefined)).toMatchObject({ read: 1 });
    const [event] = await readEvents(partner.body!, 1);
    expect(event).toMatchObject({ request_id: made.id, actor_name: 'AI', actor_id: await liveActorId('ai:triage') });
  });
});
