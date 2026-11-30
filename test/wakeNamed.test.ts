import { describe, expect, it, vi } from 'vitest';
import { accountName } from '../src/services/accountLanes';
import { dispatchBatch, type BatchResult } from '../src/services/batches';
import { fireStandby } from '../src/services/cloudDispatch';
import { createRequest } from '../src/services/requests';
import { getSetting } from '../src/services/settings';
import { noteWakeNamed, takeWakeNamed, WAKE_NAMED_MS } from '../src/services/wakeNamed';
import { act } from '../src/services/workflow';
import { FEATURE, OWNER, PARTNER, ctxOf, testEnv } from './d1';

/**
 * RT-1546 (28/11): the fire text named RT-1092 while the woken session's batch was RT-1411. The session's first ask
 * carries only the project, so the batch took the project's queue head, not the request the fire named.
 */

const none = () => undefined;
const ACCOUNT = accountName('1');
const OTHER = accountName('2');

async function setup(count = 3) {
  const env = testEnv({ FILE_LINK_SECRET: 'test-secret', CLOUD_DISPATCH_TOKEN: 'dispatch-secret' } as never);
  await env.DB.prepare("UPDATE projects SET github = 'example-org/acme-pad-order' WHERE id = 'pad-order'").run();
  const ids: number[] = [];
  for (let i = 0; i < count; i += 1) {
    const made = await createRequest(ctxOf(env, PARTNER), { ...FEATURE, title: `Yêu cầu số ${i + 1} của đối tác` });
    await act(ctxOf(env, OWNER), made.id, 'approve');
    ids.push(made.id);
  }
  return { env, ids };
}

const codes = (result: BatchResult): string[] => {
  if (result.state !== 'batch') throw new Error(`expected a batch, got ${result.state}`);
  return result.items.map((item) => item.code);
};
const code = (id: number): string => `RT-${String(id).padStart(4, '0')}`;

describe('the batch starts with the request the fire named (RT-1546)', () => {
  it('hands the named request first, not the head of the project queue', async () => {
    const { env, ids } = await setup(3);
    const now = Date.now();
    await noteWakeNamed(env, ACCOUNT, { id: ids[2]!, project_id: 'pad-order' }, now);
    expect(codes(await dispatchBatch(env, none, now + 60_000, 'pad-order', 1, null, ACCOUNT))).toEqual([code(ids[2]!)]);
    // Taken once: the account's next batch goes by the queue again.
    expect(codes(await dispatchBatch(env, none, now + 120_000, 'pad-order', 1, null, ACCOUNT))).toEqual([code(ids[0]!)]);
  });

  it('falls back to the queue when the named request was taken meanwhile, and drops the entry', async () => {
    const { env, ids } = await setup(3);
    const now = Date.now();
    await noteWakeNamed(env, ACCOUNT, { id: ids[1]!, project_id: 'pad-order' }, now);
    await env.DB.prepare("UPDATE requests SET status = 'cancelled' WHERE id = ?").bind(ids[1]).run();
    expect(codes(await dispatchBatch(env, none, now + 60_000, 'pad-order', 1, null, ACCOUNT))).toEqual([code(ids[0]!)]);
    expect(JSON.parse(await getSetting(env, `wake_named:${ACCOUNT}`))).toEqual([]);
  });

  it('uses only the asking account and only a fresh entry', async () => {
    const { env, ids } = await setup(3);
    const now = Date.now();
    await noteWakeNamed(env, OTHER, { id: ids[2]!, project_id: 'pad-order' }, now);
    expect(codes(await dispatchBatch(env, none, now + 60_000, 'pad-order', 1, null, ACCOUNT))).toEqual([code(ids[0]!)]);
    await noteWakeNamed(env, ACCOUNT, { id: ids[2]!, project_id: 'pad-order' }, now);
    expect(await takeWakeNamed(env, ACCOUNT, 'pad-order', [ids[2]!], now + WAKE_NAMED_MS + 1)).toBeNull();
  });

  it('takes the entries of one project oldest first and leaves those of other projects', async () => {
    const { env } = await setup(0);
    const now = Date.now();
    await noteWakeNamed(env, ACCOUNT, { id: 11, project_id: 'pad-order' }, now);
    await noteWakeNamed(env, ACCOUNT, { id: 12, project_id: 'other' }, now + 1);
    await noteWakeNamed(env, ACCOUNT, { id: 13, project_id: 'pad-order' }, now + 2);
    expect(await takeWakeNamed(env, ACCOUNT, 'pad-order', [11, 13], now + 10)).toBe(11);
    expect(await takeWakeNamed(env, ACCOUNT, 'pad-order', [11, 13], now + 10)).toBe(13);
    expect(await takeWakeNamed(env, ACCOUNT, 'pad-order', [11, 13], now + 10)).toBeNull();
    expect(await takeWakeNamed(env, ACCOUNT, 'other', [12], now + 10)).toBe(12);
    expect(await takeWakeNamed(env, '', 'other', [12], now + 10)).toBeNull();
  });

  it('logs a store that cannot be read and goes on without it', async () => {
    const { env } = await setup(0);
    await env.DB.prepare("INSERT INTO settings (key, value, updated_at) VALUES (?, 'not json', ?)").bind(`wake_named:${ACCOUNT}`, new Date().toISOString()).run();
    expect(await takeWakeNamed(env, ACCOUNT, 'pad-order', [1], Date.now())).toBeNull();
  });
});

describe('the fire round records the request each fire names (RT-1546)', () => {
  it('stores the named request, and that account\'s batch of the project starts with it', async () => {
    const { env } = await setup(3);
    const on = { ...env, ROUTINE_FIRE_URL: 'https://api.test/fire-1', ROUTINE_FIRE_TOKEN: 'one' } as typeof env;
    const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
    const now = Date.now();
    expect(await fireStandby(on, now, (async () => new Response('{}')) as unknown as typeof fetch)).toBe('fired');
    const wakes = info.mock.calls.map((c) => JSON.parse(String(c[0])) as Record<string, unknown>).filter((l) => l.event === 'standby_wake');
    info.mockRestore();
    const wake = wakes[0];
    const row = await env.DB.prepare("SELECT key, value FROM settings WHERE key LIKE 'wake_named:%'").first<{ key: string; value: string }>();
    expect(row).not.toBeNull();
    const account = row!.key.slice('wake_named:'.length);
    expect(account).toBe(wake?.account);
    const named = JSON.parse(row!.value) as Array<{ id: number; project: string }>;
    expect(named.map((n) => code(n.id))).toEqual(wakes.map((w) => w.for_request));
    expect(named.every((n) => n.project === 'pad-order')).toBe(true);
    expect(codes(await dispatchBatch(env, none, now + 60_000, 'pad-order', 1, null, account))).toEqual([wake?.for_request]);
  });
});
