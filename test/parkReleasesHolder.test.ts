import { describe, expect, it } from 'vitest';
import type { Env } from '../src/env';
import { createRequest } from '../src/services/requests';
import { act, setWaiting } from '../src/services/workflow';
import { AGENT, FEATURE, OWNER, PARTNER, ctxOf, testEnv } from './d1';

/** A request in progress held by `holder` (the cloud or a machine such as the iMac). */
async function held(env: Env, holder: string) {
  const owner = ctxOf(env, OWNER); const agent = ctxOf(env, AGENT);
  const made = await createRequest(ctxOf(env, PARTNER), FEATURE);
  await act(owner, made.id, 'approve');
  await act(agent, made.id, 'start');
  const until = new Date(Date.now() + 600_000).toISOString();
  await env.DB.prepare('UPDATE requests SET claimed_by = ?, claim_until = ? WHERE id = ?').bind(holder, until, made.id).run();
  const holderOf = async () => (await env.DB.prepare('SELECT claimed_by FROM requests WHERE id = ?').bind(made.id).first<{ claimed_by: string }>())?.claimed_by;
  return { agent, id: made.id, holderOf };
}

describe('a parked request lets go of its session (owner 29/11)', () => {
  it.each([
    ['imac', { waiting_on: 'scheduled', note: 'Làm tiếp sau khi build xong', resume_at: new Date(Date.now() + 30 * 60_000).toISOString() }],
    ['imac', { waiting_on: 'owner', note: 'Chọn máy in mặc định', options: ['Máy bếp', 'Máy quầy'] }],
    ['cloud', { waiting_on: 'partner', note: 'Chờ bên gửi xác nhận chi nhánh' }],
  ] as const)('frees the %s hold on a %o park', async (holder, wait) => {
    const env = testEnv();
    const { agent, id, holderOf } = await held(env, holder);
    expect(await holderOf()).toBe(holder);
    await setWaiting(agent, id, { ...wait, options: 'options' in wait ? [...wait.options] : undefined });
    expect(await holderOf()).toBe('');
  });

  it('keeps the dispatcher\'s own "working" park (keepClaim)', async () => {
    const env = testEnv();
    const { agent, id, holderOf } = await held(env, 'cloud');
    await setWaiting(agent, id, { waiting_on: 'scheduled', note: 'Đang làm (dispatcher)', resume_at: new Date(Date.now() + 60_000).toISOString() }, { keepClaim: true });
    expect(await holderOf()).toBe('cloud');
  });
});
