import { describe, expect, it } from 'vitest';
import { createRequest, getRequest } from '../src/services/requests';
import { act } from '../src/services/workflow';
import { candidates } from '../src/services/cloudDispatch';
import { runBlockerLane } from '../src/services/blockerLane';
import { markUnblocker, setUnblocker } from '../src/services/unblocker';
import { FEATURE, OWNER, PARTNER, ctxOf, testEnv } from './d1';

async function setup() {
  const env = testEnv();
  await env.DB.prepare("UPDATE projects SET github = 'example-org/acme-pad-order' WHERE id = 'pad-order'").run();
  const made = async (priority: string, title: string): Promise<number> => {
    const r = await createRequest(ctxOf(env, PARTNER), { ...FEATURE, priority, title } as never);
    await act(ctxOf(env, OWNER), r.id, 'approve');
    return r.id;
  };
  return { env, urgent: await made('urgent', 'Việc khẩn của khách'), low: await made('low', 'Cấp quyền ghi repo') };
}

describe('Gỡ chặn (RT-0561)', () => {
  it('puts a low-priority unblocker ahead of urgent work in the cloud queue', async () => {
    const { env, urgent, low } = await setup();
    expect((await candidates(env, Date.now())).map((c) => c.id)).toEqual([urgent, low]);
    const after = await setUnblocker(ctxOf(env, OWNER), low, { unblocker: true });
    expect(after.unblocker).toBe(true);
    expect((await candidates(env, Date.now())).map((c) => c.id)).toEqual([low, urgent]);
  });

  it('marks the request another one is parked on, and never re-marks one the owner cleared', async () => {
    const { env, urgent, low } = await setup();
    await env.DB.prepare("UPDATE requests SET status = 'in_progress', waiting_on = 'hub', waiting_blocked_by = ? WHERE id = ?")
      .bind(low, urgent).run();
    expect(await runBlockerLane(env, Date.now())).toMatchObject({ marked: 1 });
    expect((await getRequest(ctxOf(env, OWNER), low)).unblocker).toBe(true);

    await setUnblocker(ctxOf(env, OWNER), low, { unblocker: false });
    expect(await runBlockerLane(env, Date.now())).toMatchObject({ marked: 0 });
    expect(await markUnblocker(ctxOf(env, OWNER), low, 'x')).toBe(false);
    expect((await getRequest(ctxOf(env, OWNER), low)).unblocker).toBe(false);
  });

  it('refuses a partner and a non-boolean value', async () => {
    const { env, low } = await setup();
    await expect(setUnblocker(ctxOf(env, PARTNER), low, { unblocker: true })).rejects.toThrow();
    await expect(setUnblocker(ctxOf(env, OWNER), low, { unblocker: 'yes' })).rejects.toThrow();
  });
});

describe('Việc đã duyệt chờ lâu (RT-0930)', () => {
  it('ages approved work nobody started, oldest approval first, like long-running work', async () => {
    const { env, urgent, low } = await setup();
    const now = Date.now();
    expect((await candidates(env, now)).every((c) => c.aged === 0)).toBe(true);
    await env.DB.prepare('UPDATE requests SET decided_at = ? WHERE id = ?').bind(new Date(now - 3 * 3600_000).toISOString(), low).run();
    const queue = await candidates(env, now);
    expect(queue.map((c) => [c.id, c.aged])).toEqual([[low, 1], [urgent, 0]]);
  });
});
