import { describe, expect, it } from 'vitest';
import { CLOUD_AGENT, handleCloudMcp } from '../src/mcp/cloud';
import { handleDispatch } from '../src/mcp/dispatch';
import { AGENT as IMAC } from '../src/mcp/server';
import { autonomyPause, PAUSABLE_JOBS, setAutonomyPause } from '../src/services/autonomyPause';
import { dispatchBatch } from '../src/services/batches';
import { claimWork } from '../src/services/fleet';
import { createRequest } from '../src/services/requests';
import { act } from '../src/services/workflow';
import { FEATURE, OWNER, PARTNER, ctxOf, testEnv } from './d1';

/** RT-0503: one owner switch stops dispatch, cloud passes and the AI's own cron jobs. */

const none = () => undefined;

async function setup() {
  const env = testEnv({ FILE_LINK_SECRET: 'test-secret', CLOUD_DISPATCH_TOKEN: 'dispatch-secret' } as never);
  await env.DB.prepare("UPDATE projects SET github = 'example-org/acme-pad-order' WHERE id = 'pad-order'").run();
  const made = await createRequest(ctxOf(env, PARTNER), { ...FEATURE, title: 'Yêu cầu để thử công tắc dừng' });
  await act(ctxOf(env, OWNER), made.id, 'approve');
  return env;
}

const dispatch = (env: ReturnType<typeof testEnv>) => handleDispatch(env, new Request('https://rt.test/mcp/dispatch', {
  method: 'POST', headers: { Authorization: 'Bearer dispatch-secret', 'content-type': 'application/json' },
  body: JSON.stringify({ mode: 'batch', project_id: 'pad-order', wait: true }),
}), none);

describe('autonomy pause', () => {
  it('only the owner or the iMac AI flips it, with a reason to pause', async () => {
    const env = await setup();
    const cloud = { env, actor: CLOUD_AGENT, defer: none };
    await expect(setAutonomyPause(cloud, { paused: true, reason: 'thử dừng khẩn' })).rejects.toThrow(/Chỉ chủ dự án/);
    await expect(setAutonomyPause(ctxOf(env, OWNER), { paused: true })).rejects.toThrow(/reason/);
    expect(await setAutonomyPause({ env, actor: IMAC, defer: none }, { paused: true, reason: 'nghi bị chèn lệnh' }))
      .toMatchObject({ paused: true, reason: 'nghi bị chèn lệnh', by: IMAC.name });
    expect((await setAutonomyPause(ctxOf(env, OWNER), {})).paused).toBe(true);
    expect((await setAutonomyPause(ctxOf(env, OWNER), { paused: false })).paused).toBe(false);
  });

  it('makes the dispatcher idle with no wait while paused, and hands work out again after', async () => {
    const env = await setup();
    await setAutonomyPause(ctxOf(env, OWNER), { paused: true, reason: 'kiểm tra an toàn' });
    const idle = await (await dispatch(env)).json() as { state: string; reason: string; wait_seconds?: number };
    expect(idle).toMatchObject({ state: 'idle' });
    expect(idle.reason).toContain('kiểm tra an toàn');
    expect(idle.wait_seconds).toBeUndefined();
    await setAutonomyPause(ctxOf(env, OWNER), { paused: false });
    expect(await (await dispatch(env)).json()).toMatchObject({ state: 'batch' });
  });

  it('refuses every call of a live cloud pass while paused', async () => {
    const env = await setup();
    const batch = await dispatchBatch(env, none);
    if (batch.state !== 'batch') throw new Error('expected a batch');
    const token = batch.items[0]!.pass.token;
    const call = () => handleCloudMcp(env, new Request('https://rt.test/mcp/cloud', {
      method: 'POST', headers: { Authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    }), none);
    expect((await call()).status).toBe(200);
    await setAutonomyPause(ctxOf(env, OWNER), { paused: true, reason: 'dừng phiên đang chạy' });
    const refused = await call();
    expect(refused.status).toBe(423);
    expect(await refused.json()).toMatchObject({ code: 'AUTONOMY_PAUSED' });
  });

  it('refuses the iMac watcher a claim while paused', async () => {
    const env = await setup();
    const id = (await env.DB.prepare("SELECT id FROM requests ORDER BY id DESC LIMIT 1").first<{ id: number }>())!.id;
    await setAutonomyPause(ctxOf(env, OWNER), { paused: true, reason: 'dừng cả máy iMac' });
    const claim = await claimWork(env, { machine: 'imac', id });
    expect(claim).toMatchObject({ claimed: false });
    expect(claim.reason).toContain('dừng cả máy iMac');
  });

  it('treats an unreadable value as paused and lists the AI-acting cron jobs', async () => {
    const env = await setup();
    await env.DB.prepare("INSERT INTO settings (key, value, updated_at) VALUES ('autonomy_pause', '{oops', '2026-11-21')").run();
    expect((await autonomyPause(env)).paused).toBe(true);
    expect([...PAUSABLE_JOBS]).toEqual(expect.arrayContaining(['triage', 'ops_agent', 'accept_check', 'standby_fire', 'needs_info_sweep']));
    expect(PAUSABLE_JOBS.has('health_check')).toBe(false);
  });
});
