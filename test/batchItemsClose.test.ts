import { describe, expect, it } from 'vitest';
import { accountName } from '../src/services/accountLanes';
import { dispatchBatch } from '../src/services/batches';
import { createRequest } from '../src/services/requests';
import { act } from '../src/services/workflow';
import { FEATURE, OWNER, PARTNER, ctxOf, testEnv } from './d1';

/** RT-0934: a request that leaves approved/in_progress no longer holds a batch item, whichever code path closed it. */

const ACCOUNT = accountName('1');

async function inBatch() {
  const env = testEnv({ FILE_LINK_SECRET: 'test-secret', CLOUD_DISPATCH_TOKEN: 'dispatch-secret' } as never);
  await env.DB.prepare("UPDATE projects SET github = 'example-org/acme-pad-order' WHERE id = 'pad-order'").run();
  const made = await createRequest(ctxOf(env, PARTNER), { ...FEATURE, title: 'Yêu cầu trong lô' });
  await act(ctxOf(env, OWNER), made.id, 'approve');
  const batch = await dispatchBatch(env, () => undefined, Date.now(), undefined, 1, null, ACCOUNT);
  if (batch.state !== 'batch') throw new Error('expected a batch');
  return { env, id: made.id };
}

const item = (env: ReturnType<typeof testEnv>, id: number) =>
  env.DB.prepare('SELECT active, released_at FROM batch_items WHERE request_id = ?').bind(id).first<{ active: number; released_at: string }>();

describe('batch items of closed requests', () => {
  it('stays active while the request is in progress', async () => {
    const { env, id } = await inBatch();
    await env.DB.prepare("UPDATE requests SET waiting_on = 'scheduled' WHERE id = ?").bind(id).run();
    await env.DB.prepare("UPDATE requests SET status = 'in_progress' WHERE id = ?").bind(id).run();
    expect(await item(env, id)).toMatchObject({ active: 1, released_at: '' });
  });

  it.each(['accepted', 'delivered', 'cancelled', 'needs_info', 'rejected'])('is released when the request becomes %s', async (status) => {
    const { env, id } = await inBatch();
    await env.DB.prepare('UPDATE requests SET status = ? WHERE id = ?').bind(status, id).run();
    const row = await item(env, id);
    expect(row?.active).toBe(0);
    expect(row?.released_at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  });

  it('is released through the real workflow (cancel)', async () => {
    const { env, id } = await inBatch();
    await act(ctxOf(env, OWNER), id, 'cancel', { note: 'không cần nữa' });
    expect((await item(env, id))?.active).toBe(0);
  });
});
