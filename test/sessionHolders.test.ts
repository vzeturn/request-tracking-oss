import { afterEach, describe, expect, it, vi } from 'vitest';
import { candidates, dispatchNext, fireStandby } from '../src/services/cloudDispatch';
import { loadHolders, sessionHolders, holdersText } from '../src/services/sessionHolders';
import { createRequest } from '../src/services/requests';
import { FEATURE, OWNER, PARTNER, approveIfPending, ctxOf, testEnv } from './d1';

// RT-1250: when every cloud seat is taken, the round says which sessions hold them and the seat goes to due scheduled work first.
const none = () => undefined;
const iso = (ms: number) => new Date(ms).toISOString();

async function setup(extra: Record<string, string> = {}) {
  const env = testEnv({
    FILE_LINK_SECRET: 'test-secret', CLOUD_DISPATCH_TOKEN: 'dispatch-secret', ROUTINE_FIRE_URL: 'https://api.test/fire', ROUTINE_FIRE_TOKEN: 'fire-secret',
    ROUTINE_SESSIONS: '1', ...extra,
  } as never);
  await env.DB.prepare("INSERT INTO settings (key, value, updated_at) VALUES ('dispatch_tuning', '{\"min_queue_to_wake\":1}', '2026-01-01T00:00:00Z')").run();
  await env.DB.prepare("UPDATE projects SET github = 'example-org/acme-pad-order' WHERE id = 'pad-order'").run();
  return env;
}
const make = async (env: Awaited<ReturnType<typeof setup>>, over = {}) => {
  const created = await createRequest(ctxOf(env, PARTNER), { ...FEATURE, ...over });
  await approveIfPending(ctxOf(env, OWNER), created.id);
  return created.id;
};

afterEach(() => vi.restoreAllMocks());

describe('sessions holding the cloud seats (RT-1250)', () => {
  it('lists the live session with its request, start, last call and cost, and logs it when no seat is free', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.spyOn(console, 'info').mockImplementation(() => undefined);
    const env = await setup();
    const held = await make(env);
    const start = Date.now();
    const granted = await dispatchNext(env, none, start);
    expect(granted.state).toBe('work');
    await env.DB.prepare('UPDATE cloud_passes SET session = ?, last_seen_at = ? WHERE request_id = ?').bind('4f26b9fb-session', iso(start + 60_000), held).run();
    await env.DB.prepare(
      `INSERT INTO ai_session_usage (session_id, day, slot, model, machine, project_id, input_tokens, cache_read, cache_write_5m, cache_write_1h,
         output_tokens, attended_minutes, list_cost_usd, received_at) VALUES ('4f26b9fb-session', '2026-11-25', 0, 'm', 'cloud-a1', 'pad-order', 0, 0, 0, 0, 0, 0, 17.2, ?)`,
    ).bind(iso(start)).run();
    const holders = await sessionHolders(env, start + 120_000);
    expect(holders).toHaveLength(1);
    expect(holders[0]).toMatchObject({ id: '4f26b9fb-session', requests: [`RT-${String(held).padStart(4, '0')}`], last_seen_at: iso(start + 60_000), cost_usd: 17.2 });
    expect(holders[0]?.started_at).toBe(iso(start));

    // A second request waits; the only seat is taken, so the round skips with no_room and records the holder.
    await make(env, { title: 'Việc mới chờ phiên rảnh' });
    const fetcher = vi.fn(async () => new Response('{}', { status: 200 })) as unknown as typeof fetch;
    expect(await fireStandby(env, start + 120_000, fetcher)).toBe('idle');
    const logged = warn.mock.calls.map((c) => String(c[0])).find((line) => line.includes('dispatch_no_free_session'));
    expect(logged).toBeDefined();
    const snapshot = await loadHolders(env);
    expect(snapshot).toMatchObject({ max: 1, live: 1 });
    expect(holdersText(snapshot)).toContain('4f26b9fb');
    expect(holdersText(snapshot)).toContain('$17.2');
  });

  it('hands a freed seat to a due scheduled request before a newer approved one', async () => {
    vi.spyOn(console, 'info').mockImplementation(() => undefined);
    const env = await setup();
    const now = Date.now();
    const due = await make(env, { title: 'Việc lịch hẹn đã đến hạn' });
    await env.DB.prepare(
      `UPDATE requests SET status = 'in_progress', waiting_on = 'scheduled', waiting_until = ?, waiting_note = 'Chờ build', claimed_by = '', started_at = ?, priority = 'low' WHERE id = ?`,
    ).bind(iso(now - 60 * 60_000), iso(now - 100 * 60_000), due).run();
    const fresh = await make(env, { title: 'Việc mới ưu tiên cao', priority: 'high' });
    const order = (await candidates(env, now)).map((c) => c.id);
    expect(order.indexOf(due)).toBeGreaterThanOrEqual(0);
    expect(order.indexOf(due)).toBeLessThan(order.indexOf(fresh));
  });
});
