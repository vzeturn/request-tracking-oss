import { describe, expect, it } from 'vitest';
import worker from '../src/index';
import type { Env } from '../src/env';
import { createRequest } from '../src/services/requests';
import { VIEW_NAME_PREFIX, VIEW_SEARCH_TERM, viewCheck, type ViewCapture, type ViewSeen } from '../src/services/viewCheck';
import { FEATURE, PARTNER, ctxOf, testEnv } from './d1';

/** RT-0399: saved-view check service and the "views" capture scope guard. */

const exec = { waitUntil: (work: Promise<unknown>) => { void work.catch(() => undefined); }, passThroughOnException() {} };
const call = (env: Env, path: string, cookie: string, init: RequestInit = {}) =>
  (worker as { fetch: (r: Request, e: unknown, c: unknown) => Promise<Response> }).fetch(
    new Request(`https://rt.test${path}`, { ...init, headers: { Cookie: cookie, 'Content-Type': 'application/json', ...(init.headers ?? {}) } }), env, exec);
type Raw = { prepare: (sql: string) => { all: (...a: unknown[]) => unknown[] } };
const raw = (env: Env): Raw => (env.DB as unknown as { raw: Raw }).raw;
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1]);
const SEEN: ViewSeen = { search_value: VIEW_SEARCH_TERM, group_checked: false, row_count: 11, url: '/?q=RT-0&group=0', saved_listed: true, restored: true, cleanup: 'deleted' };
const open = (env: Env) => raw(env).prepare('SELECT COUNT(*) AS n FROM sessions WHERE scope_request_id IS NOT NULL AND revoked_at IS NULL').all();
const views = (env: Env, email: string) => raw(env).prepare('SELECT name FROM saved_views WHERE user_email = ?').all(email);

describe('saved view check (RT-0399)', () => {
  it('a views session saves and deletes its own view only; plain capture sessions and other writes are refused', async () => {
    const env = testEnv();
    const own = await createRequest(ctxOf(env, PARTNER), FEATURE);
    const seen: Record<string, unknown> = {};
    const capture: ViewCapture = async (url, cookie, viewport, name, term) => {
      const jar = `${cookie.name}=${cookie.value}`;
      Object.assign(seen, { url, viewport, name, term, jar });
      const saved = await call(env, '/api/me/views', jar, { method: 'POST', body: JSON.stringify({ name, query: `q=${term}` }) });
      seen.save = saved.status;
      const view = await saved.json() as { id: number };
      seen.listed = (await call(env, '/api/me/views', jar)).status;
      seen.create = (await call(env, '/api/requests', jar, { method: 'POST', body: JSON.stringify(FEATURE) })).status;
      seen.delete = (await call(env, `/api/me/views/${view.id}`, jar, { method: 'DELETE' })).status;
      return { png: PNG, seen: SEEN };
    };
    const result = await viewCheck(env, capture, own.id, 'partner', 'desktop');
    expect(result).toMatchObject({ role: 'partner', account: 'ai-shot-partner@test.rt.hubsite.example', url: 'https://rt.test/', cleanup: 'deleted' });
    expect(result!.view_name.startsWith(VIEW_NAME_PREFIX)).toBe(true);
    expect(seen).toMatchObject({ term: VIEW_SEARCH_TERM, save: 201, listed: 200, create: 403, delete: 204 });
    expect(views(env, result!.account)).toEqual([]);
    expect((await call(env, '/api/me', String(seen.jar))).status).toBe(401);
    expect(open(env)).toEqual([{ n: 0 }]);
  });

  it('a plain capture session (scope 0 or 1) gets 403 CAPTURE_SCOPE on saving and deleting views', async () => {
    const env = testEnv();
    const own = await createRequest(ctxOf(env, PARTNER), FEATURE);
    const { createCaptureSession } = await import('../src/sessions');
    for (const pages of [false, true] as const) {
      const session = await createCaptureSession(env, 'ai-shot-partner@test.rt.hubsite.example', own.id, 'acme', 'thử', pages);
      const jar = `rt_session=${session.token}`;
      const post = await call(env, '/api/me/views', jar, { method: 'POST', body: JSON.stringify({ name: 'x', query: '' }) });
      expect(post.status).toBe(403);
      expect(await post.json()).toMatchObject({ code: 'CAPTURE_SCOPE' });
      const del = await call(env, '/api/me/views/1', jar, { method: 'DELETE' });
      expect(del.status).toBe(403);
      expect(await del.json()).toMatchObject({ code: 'CAPTURE_SCOPE' });
      expect((await call(env, '/api/me/views', jar)).status).toBe(pages ? 200 : 403);
    }
  });

  it('a views session cannot delete another account\'s view', async () => {
    const env = testEnv();
    const own = await createRequest(ctxOf(env, PARTNER), FEATURE);
    const { createCaptureSession } = await import('../src/sessions');
    (env.DB as unknown as { raw: { exec: (sql: string) => void } }).raw.exec(
      "INSERT INTO saved_views (user_email, name, query, created_at) VALUES ('someone@acme.example', 'của người khác', '', '2026-11-20T00:00:00.000Z')");
    const other = (raw(env).prepare("SELECT id FROM saved_views WHERE user_email = 'someone@acme.example'").all() as { id: number }[])[0]!.id;
    const session = await createCaptureSession(env, 'ai-shot-partner@test.rt.hubsite.example', own.id, 'acme', 'thử', 'views');
    const del = await call(env, `/api/me/views/${other}`, `rt_session=${session.token}`, { method: 'DELETE' });
    expect(del.status).toBe(404);
    expect(views(env, 'someone@acme.example')).toHaveLength(1);
  });

  it('revokes the session and removes the view even when the capture throws or the page failed to delete it', async () => {
    const env = testEnv();
    const own = await createRequest(ctxOf(env, PARTNER), FEATURE);
    const account = 'ai-shot-partner@test.rt.hubsite.example';
    let leftName = '';
    const throwing: ViewCapture = async (_u, _c, _v, name) => {
      leftName = name;
      (env.DB as unknown as { raw: { exec: (sql: string) => void } }).raw.exec(
        `INSERT INTO saved_views (user_email, name, query, created_at) VALUES ('${account}', '${name}', '', '2026-11-20T00:00:00.000Z')`);
      throw new Error('browser died');
    };
    await expect(viewCheck(env, throwing, own.id, 'partner', 'desktop')).rejects.toThrow('browser died');
    expect(open(env)).toEqual([{ n: 0 }]);
    expect(views(env, account)).toEqual([]);

    const failedInPage: ViewCapture = async (_u, _c, _v, name) => {
      (env.DB as unknown as { raw: { exec: (sql: string) => void } }).raw.exec(
        `INSERT INTO saved_views (user_email, name, query, created_at) VALUES ('${account}', '${name}', '', '2026-11-20T00:00:00.000Z')`);
      return { png: PNG, seen: { ...SEEN, cleanup: 'failed' } };
    };
    const result = await viewCheck(env, failedInPage, own.id, 'partner', 'desktop');
    expect(leftName).not.toBe('');
    expect(result!.cleanup).toBe('deleted_by_server');
    expect(views(env, account)).toEqual([]);
  });

  it('returns null for an unknown request without opening a session', async () => {
    const env = testEnv();
    expect(await viewCheck(env, async () => { throw new Error('not called'); }, 9999, 'owner', 'desktop')).toBeNull();
    expect(raw(env).prepare('SELECT COUNT(*) AS n FROM sessions').all()).toEqual([{ n: 0 }]);
  });
});
