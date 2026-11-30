import { describe, expect, it } from 'vitest';
import { autoAcceptAt } from '../src/shared';
import { createRequest, getRequest } from '../src/services/requests';
import { act, addComment } from '../src/services/workflow';
import { NOTICE_EVENT, runAutoAccept } from '../src/services/autoAccept';
import { AGENT, FEATURE, PARTNER, ctxOf, testEnv } from './d1';

const HOUR = 3_600_000;
const SOLUTION = { solution: 'Thêm tùy chọn in một phiếu cho mỗi món.', result: 'Đã chạy trên hệ thống thật.' };

const delivered = async () => {
  const env = testEnv();
  const agent = ctxOf(env, AGENT);
  const made = await createRequest(agent, FEATURE, { ownerDirect: true });
  await act(agent, made.id, 'start');
  const request = await act(agent, made.id, 'deliver', SOLUTION);
  const at = Date.parse(request.delivered_at!);
  return { env, id: made.id, at };
};

describe('automatic acceptance', () => {
  it('reminds a day before, then accepts after three silent days', async () => {
    const { env, id, at } = await delivered();
    expect(await runAutoAccept(env, at + 47 * HOUR)).toMatchObject({ noticed: 0, accepted: 0 });
    expect(await runAutoAccept(env, at + 48 * HOUR)).toMatchObject({ noticed: 1, accepted: 0 });
    expect(await runAutoAccept(env, at + 50 * HOUR)).toMatchObject({ noticed: 0, accepted: 0 });
    const waiting = await getRequest(ctxOf(env, PARTNER), id);
    expect(waiting.events.filter((e) => e.kind === NOTICE_EVENT)).toHaveLength(1);
    expect(await runAutoAccept(env, at + 72 * HOUR + 1)).toMatchObject({ accepted: 1 });
    const done = await getRequest(ctxOf(env, PARTNER), id);
    expect(done.status).toBe('accepted');
    expect(done.actions).toContain('reopen');
  });

  it('restarts the clock when the partner replies', async () => {
    const { env, id, at } = await delivered();
    await addComment(ctxOf(env, PARTNER), id, { body: 'Mai mình in thử ở bếp rồi báo.' });
    await env.DB.prepare('UPDATE comments SET created_at = ? WHERE request_id = ?').bind(new Date(at + 40 * HOUR).toISOString(), id).run();
    const request = await getRequest(ctxOf(env, PARTNER), id);
    const due = Date.parse(autoAcceptAt(request)!);
    expect(due).toBe(at + (40 + 72) * HOUR);
    expect(await runAutoAccept(env, at + 49 * HOUR)).toMatchObject({ noticed: 0, accepted: 0 });
    expect(await runAutoAccept(env, due - 24 * HOUR)).toMatchObject({ noticed: 1, accepted: 0 });
    expect(await runAutoAccept(env, due - 1)).toMatchObject({ accepted: 0 });
    expect(await runAutoAccept(env, due)).toMatchObject({ accepted: 1 });
  });

  it('can be switched off', async () => {
    const { env, at } = await delivered();
    env.AUTO_ACCEPT_OFF = '1';
    expect(await runAutoAccept(env, at + 100 * HOUR)).toMatchObject({ accepted: 0, noticed: 0 });
  });
});

describe('automatic acceptance of an overdue backlog', () => {
  it('warns first and waits a full notice period before closing', async () => {
    const { env, id, at } = await delivered();
    const late = at + 10 * 24 * HOUR;
    expect(await runAutoAccept(env, late)).toMatchObject({ noticed: 1, accepted: 0 });
    expect(await runAutoAccept(env, late + 23 * HOUR)).toMatchObject({ accepted: 0 });
    expect(await runAutoAccept(env, late + 24 * HOUR)).toMatchObject({ accepted: 1 });
    expect((await getRequest(ctxOf(env, PARTNER), id)).status).toBe('accepted');
  });
});
