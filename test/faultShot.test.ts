import { describe, expect, it } from 'vitest';
import worker from '../src/index';
import type { Env } from '../src/env';
import { createRequest } from '../src/services/requests';
import { editablePatch, undoApprovePatch } from '../src/services/faultFlows';
import { faultPath, faultShot, waitForCall, type FaultCall, type FaultCapture, type FaultObservation } from '../src/services/faultShot';
import { FEATURE, PARTNER, ctxOf, testEnv } from './d1';

/** RT-0399: fault screenshots (simulated in the tool's browser only) with fake ports. */

const exec = { waitUntil: (work: Promise<unknown>) => { void work.catch(() => undefined); }, passThroughOnException() {} };
const call = (env: Env, path: string, cookie: string, init: RequestInit = {}) =>
  (worker as { fetch: (r: Request, e: unknown, c: unknown) => Promise<Response> }).fetch(
    new Request(`https://rt.test${path}`, { ...init, headers: { Cookie: cookie, 'Content-Type': 'application/json', ...(init.headers ?? {}) } }), env, exec);
type Raw = { prepare: (sql: string) => { all: (...a: unknown[]) => unknown[] } };
const raw = (env: Env): Raw => (env.DB as unknown as { raw: Raw }).raw;
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1]);
const SEEN: FaultObservation = { texts: [], facts: {}, calls: [], rolled_back: false };
const open = (env: Env) => raw(env).prepare('SELECT COUNT(*) AS n FROM sessions WHERE scope_request_id IS NOT NULL AND revoked_at IS NULL').all();

describe('fault screenshots (RT-0399)', () => {
  it('paths: the form scenarios open the edit form of the request (RT-1690), the others its page', () => {
    expect(faultPath('asleep_retry', 5)).toBe('/r/5/edit');
    expect(faultPath('server_error_rollback', 5)).toBe('/r/5');
    expect(faultPath('undo_approve', 5)).toBe('/r/5');
    expect(faultPath('form_grow', 5)).toBe('/r/5/edit');
    expect(editablePatch(5)).toContain('/api/requests/5$');
    expect(editablePatch(5)).toContain('can_edit: true');
  });

  it('undo_approve hands the capture the request and the actions before and after approval (RT-0439)', async () => {
    const env = testEnv();
    const own = await createRequest(ctxOf(env, PARTNER), FEATURE);
    let extra: unknown;
    const capture: FaultCapture = async (_u, _c, _v, _s, _p, given) => { extra = given; return { png: PNG, seen: SEEN }; };
    const result = await faultShot(env, capture, own.id, 'owner', 'desktop', 'undo_approve', null);
    expect(result).toMatchObject({ scenario: 'undo_approve', project: null, url: `https://rt.test/r/${own.id}` });
    expect(extra).toMatchObject({ requestId: own.id, submittedActions: expect.arrayContaining(['approve']) });
    expect((extra as { approvedActions: string[] }).approvedActions).not.toContain('approve');
    const patch = undoApprovePatch(own.id, ['approve'], ['start']);
    expect(patch).toContain(`/api/requests/${own.id}/actions$`);
    expect(patch).toContain('__approveCalls');
    expect(open(env)).toEqual([{ n: 0 }]);
  });

  it('form_grow opens the edit form of a request of a SaaS project (RT-0439, RT-1690)', async () => {
    const env = testEnv();
    const own = await createRequest(ctxOf(env, PARTNER), FEATURE);
    const capture: FaultCapture = async () => ({ png: PNG, seen: { ...SEEN, facts: { height_before_px: 60, height_after_px: 180 } } });
    const result = await faultShot(env, capture, own.id, 'partner', 'mobile', 'form_grow', null);
    expect(result).toMatchObject({ scenario: 'form_grow', project: 'pad-order', url: `https://rt.test/r/${own.id}/edit` });
  });

  it('asleep_retry takes the SaaS project of the request and the session stays read only, then is revoked', async () => {
    const env = testEnv();
    const own = await createRequest(ctxOf(env, PARTNER), FEATURE);
    const seen: Record<string, unknown> = {};
    const capture: FaultCapture = async (url, cookie, _v, scenario, project) => {
      const jar = `${cookie.name}=${cookie.value}`;
      Object.assign(seen, { url, scenario, project, jar });
      seen.tenants = (await call(env, '/api/projects/pad-order/tenants', jar)).status;
      seen.write = (await call(env, '/api/requests', jar, { method: 'POST', body: JSON.stringify(FEATURE) })).status;
      seen.comment = (await call(env, `/api/requests/${own.id}/comments`, jar, { method: 'POST', body: '{}' })).status;
      return { png: PNG, seen: SEEN };
    };
    const result = await faultShot(env, capture, own.id, 'partner', 'desktop', 'asleep_retry', null);
    expect(result).toMatchObject({ scenario: 'asleep_retry', project: 'pad-order', url: `https://rt.test/r/${own.id}/edit` });
    expect(seen).toMatchObject({ project: 'pad-order', write: 403, comment: 403 });
    expect((await call(env, '/api/me', String(seen.jar))).status).toBe(401);
    expect(open(env)).toEqual([{ n: 0 }]);
  });

  it('server_error_rollback opens the request page; writes stay refused 403 for the session', async () => {
    const env = testEnv();
    const own = await createRequest(ctxOf(env, PARTNER), FEATURE);
    const seen: Record<string, unknown> = {};
    const capture: FaultCapture = async (url, cookie, _v, _s, project) => {
      const jar = `${cookie.name}=${cookie.value}`;
      Object.assign(seen, { url, project });
      seen.read = (await call(env, `/api/requests/${own.id}`, jar)).status;
      seen.priority = (await call(env, `/api/requests/${own.id}/priority`, jar, { method: 'POST', body: '{"priority":"urgent"}' })).status;
      return { png: PNG, seen: { ...SEEN, rolled_back: true } };
    };
    const result = await faultShot(env, capture, own.id, 'owner', 'mobile', 'server_error_rollback', null);
    expect(result).toMatchObject({ project: null, url: `https://rt.test/r/${own.id}`, seen: { rolled_back: true } });
    expect(seen).toMatchObject({ read: 200, priority: 403 });
    expect(open(env)).toEqual([{ n: 0 }]);
  });

  it('missing request or SaaS project: no session is opened; a throwing capture still revokes', async () => {
    const env = testEnv();
    const own = await createRequest(ctxOf(env, PARTNER), FEATURE);
    const never: FaultCapture = async () => { throw new Error('not called'); };
    expect(await faultShot(env, never, 9999, 'owner', 'desktop', 'asleep_retry', null)).toEqual({ missing: 'request' });
    expect(await faultShot(env, never, own.id, 'owner', 'desktop', 'asleep_retry', 'nope')).toEqual({ missing: 'project' });
    raw(env).prepare("UPDATE projects SET kind = 'dedicated'").all();
    expect(await faultShot(env, never, own.id, 'owner', 'desktop', 'asleep_retry', null)).toEqual({ missing: 'project' });
    expect(raw(env).prepare('SELECT COUNT(*) AS n FROM sessions').all()).toEqual([{ n: 0 }]);
    const boom: FaultCapture = async () => { throw new Error('timeout'); };
    await expect(faultShot(env, boom, own.id, 'owner', 'desktop', 'server_error_rollback', null)).rejects.toThrow('timeout');
    expect(open(env)).toEqual([{ n: 0 }]);
  });
});

describe('waitForCall (RT-0399)', () => {
  it('resolves true once a matching call is recorded and false when none comes', async () => {
    const calls: FaultCall[] = [];
    setTimeout(() => calls.push({ method: 'POST', path: '/api/requests/1/comments', status: 500, served: 'simulated' }), 30);
    expect(await waitForCall(calls, /\/comments$/, 1000, 10)).toBe(true);
    expect(await waitForCall([], /\/comments$/, 30, 10)).toBe(false);
  });
});
