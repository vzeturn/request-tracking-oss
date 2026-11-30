import { describe, expect, it } from 'vitest';
import { act } from '../../src/services/workflow';
import { createRequest } from '../../src/services/requests';
import { requestImacAccess } from '../../src/services/imacAccess';
import { openDecisionOf } from '../../src/services/decisions';
import { alertUrlOf } from '../../src/services/ownerAlerts';
import { F3_SETTING, answerLinkFor, createAnswerLink, f3Enabled, readAnswerLink } from '../../src/services/ownerAnswerLink';
import { answerByLink } from '../../src/services/ownerAnswer';
import type { Env } from '../../src/env';
import { app } from '../../src/index';
import { AGENT, FEATURE, OWNER, PARTNER, ctxOf, testEnv } from '../d1';

/** F3 (RT-1537): one-tap answer links for an owner decision, signed, single-use and short-lived. */

const NOW = Date.parse('2026-11-28T10:00:00Z');
const PAID = { missing: ['quyền admin GitHub org'], why: 'cần nâng gói trả phí GitHub Team để bật branch protection' };
const defer = (work: Promise<unknown>) => { void work.catch(() => undefined); };

async function setFlag(env: Env, value: unknown) {
  await env.DB.prepare('INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .bind(F3_SETTING, JSON.stringify(value), new Date(NOW).toISOString()).run();
}

async function setup(flag: unknown = { enabled: true, until: '2026-12-31T00:00:00Z' }) {
  const env = testEnv({ FILE_LINK_SECRET: 'test-secret' } as never);
  const made = await createRequest(ctxOf(env, PARTNER), { ...FEATURE, title: 'Việc cần quyết định' });
  await act(ctxOf(env, OWNER), made.id, 'approve');
  await env.DB.prepare("UPDATE requests SET status = 'in_progress' WHERE id = ?").bind(made.id).run();
  await requestImacAccess(ctxOf(env, AGENT), made.id, PAID);
  if (flag !== null) await setFlag(env, flag);
  return { env, id: made.id };
}

const tokenOf = (url: string): string => url.slice(url.lastIndexOf('/a/') + 3);
const comments = async (env: Env, id: number) =>
  (await env.DB.prepare('SELECT body, author_kind FROM comments WHERE request_id = ? ORDER BY id').bind(id)
    .all<{ body: string; author_kind: string }>()).results;

describe('one-tap owner answer links (F3, RT-1537)', () => {
  it('rejects_expired_or_reused_token', async () => {
    const { env, id } = await setup();
    const askId = (await openDecisionOf(env, id))!.id;
    const url = await createAnswerLink(env, id, 60, NOW);
    expect(url).toMatch(/^https:\/\/rt\.test\/a\/\d+\.\d+\.\d+\.[A-Za-z0-9_-]+$/);
    const token = tokenOf(url);
    const before = await comments(env, id);

    // Expired: refused with a clear message, nothing changes.
    await expect(answerByLink(env, token, 0, defer, NOW + 61 * 60_000)).rejects.toMatchObject({ status: 410, code: 'LINK_EXPIRED' });
    expect(await comments(env, id)).toEqual(before);
    expect((await openDecisionOf(env, id))?.id).toBe(askId);

    // Tampered: a changed option, request or expiry breaks the signature.
    const [req, ask, exp, sig] = token.split('.');
    await expect(readAnswerLink(env, `${req}.${ask}.${Number(exp) + 3600}.${sig}`, NOW)).rejects.toMatchObject({ status: 404, code: 'LINK_INVALID' });
    await expect(readAnswerLink(env, 'not-a-token', NOW)).rejects.toMatchObject({ status: 404, code: 'LINK_INVALID' });

    // First use answers; a second use is refused and changes nothing.
    await answerByLink(env, token, 2, defer, NOW);
    const after = await comments(env, id);
    await expect(answerByLink(env, token, 0, defer, NOW)).rejects.toMatchObject({ status: 410, code: 'LINK_USED' });
    await expect(readAnswerLink(env, token, NOW)).rejects.toMatchObject({ status: 410, code: 'LINK_USED' });
    expect(await comments(env, id)).toEqual(after);

    // A new question on the same request gets a new ask: the old link still does not answer it.
    await requestImacAccess(ctxOf(env, AGENT), id, PAID);
    expect(await openDecisionOf(env, id)).not.toBeNull();
    await expect(answerByLink(env, token, 0, defer, NOW)).rejects.toMatchObject({ status: 410, code: 'LINK_USED' });
  });

  it('records_option_as_owner_comment', async () => {
    const { env, id } = await setup();
    const token = tokenOf(await createAnswerLink(env, id, 24 * 60, NOW));
    const view = await readAnswerLink(env, token, NOW);
    expect(view).toMatchObject({ request_id: id, options: ['Chỉ dự án pad-order', 'Cấp cho cả tổ chức', 'Không cấp'], multi_select: false });
    await expect(answerByLink(env, token, 7, defer, NOW)).rejects.toMatchObject({ status: 400 });
    const done = await answerByLink(env, token, 2, defer, NOW);
    expect(done).toMatchObject({ request_id: id, answer: 'Không cấp' });
    expect(await comments(env, id)).toContainEqual({ body: 'Chọn: Không cấp', author_kind: 'owner' });
    expect(await openDecisionOf(env, id)).toBeNull();
  });

  it('is off by default and after its expiry: no link is made and no link answers', async () => {
    const off = await setup(null);
    expect(await f3Enabled(off.env, NOW)).toBe(false);
    await expect(createAnswerLink(off.env, off.id, 60, NOW)).rejects.toMatchObject({ code: 'FEATURE_OFF' });
    expect(await answerLinkFor(off.env, off.id, NOW)).toBe('');

    const { env, id } = await setup();
    const token = tokenOf(await createAnswerLink(env, id, 60, NOW));
    await setFlag(env, { enabled: true, until: '2026-11-01T00:00:00Z' });
    expect(await f3Enabled(env, NOW)).toBe(false);
    await expect(readAnswerLink(env, token, NOW)).rejects.toMatchObject({ code: 'FEATURE_OFF' });
    await setFlag(env, { enabled: true, until: '' });
    expect(await f3Enabled(env, NOW)).toBe(false);
  });

  it('refuses a request with no open owner decision and bounds the lifetime', async () => {
    const { env, id } = await setup();
    await expect(createAnswerLink(env, 999_999, 60, NOW)).rejects.toMatchObject({ status: 404 });
    await expect(createAnswerLink(env, id, 0, NOW)).rejects.toMatchObject({ status: 400 });
    await expect(createAnswerLink(env, id, 8 * 24 * 60, NOW)).rejects.toMatchObject({ status: 400 });
  });

  it('serves the link over /a: read-only GET, POST answers once, private headers, clear JSON errors', async () => {
    const { env, id } = await setup();
    const token = tokenOf(await createAnswerLink(env, id, 60));
    const exec = { waitUntil: defer, passThroughOnException: () => undefined } as unknown as ExecutionContext;
    const view = await app.request(`/a/${token}/ask`, {}, env, exec);
    expect(view.status).toBe(200);
    expect(view.headers.get('cache-control')).toBe('no-store');
    expect(view.headers.get('referrer-policy')).toBe('no-referrer');
    expect(await view.json()).toMatchObject({ request_id: id, options: expect.any(Array) });
    const bad = await app.request('/a/1.2.3.forged/ask', {}, env, exec);
    expect(bad.status).toBe(404);
    expect(await bad.json()).toMatchObject({ code: 'LINK_INVALID' });
    const post = (body: string) => app.request(`/a/${token}`, { method: 'POST', body, headers: { 'Content-Type': 'application/json' } }, env, exec);
    expect((await post('nope')).status).toBe(400);
    const ok = await post(JSON.stringify({ optionIndex: 2 }));
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({ answer: 'Không cấp' });
    const again = await post(JSON.stringify({ optionIndex: 0 }));
    expect(again.status).toBe(410);
    expect(await again.json()).toMatchObject({ code: 'LINK_USED' });
  });

  it('points the decision push at the answer link when on, at the request page otherwise', async () => {
    const { env, id } = await setup();
    expect(await alertUrlOf(env, { playbook: 'decision', title: 't', requestId: id }, NOW)).toMatch(/^https:\/\/rt\.test\/a\//);
    expect(await alertUrlOf(env, { playbook: 'owner_action', title: 't', requestId: id }, NOW)).toBe(`/r/${id}`);
    expect(await alertUrlOf(env, { playbook: 'hub_call', title: 't' }, NOW)).toBe('/');
    await setFlag(env, { enabled: false, until: '2026-12-31T00:00:00Z' });
    expect(await alertUrlOf(env, { playbook: 'decision_urgent', title: 't', requestId: id }, NOW)).toBe(`/r/${id}`);
  });
});
