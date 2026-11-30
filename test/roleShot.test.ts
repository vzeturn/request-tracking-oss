import { describe, expect, it } from 'vitest';
import worker from '../src/index';
import type { Env } from '../src/env';
import { userActor } from '../src/auth';
import { callInspectTool } from '../src/mcp/inspect';
import { createRequest } from '../src/services/requests';
import type { Capture } from '../src/services/roleShot';
import { FEATURE, PARTNER, ctxOf, testEnv } from './d1';

const exec = { waitUntil: (work: Promise<unknown>) => { void work.catch(() => undefined); }, passThroughOnException() {} };
const call = (env: Env, path: string, cookie: string, init: RequestInit = {}) =>
  (worker as { fetch: (r: Request, e: unknown, c: unknown) => Promise<Response> }).fetch(
    new Request(`https://rt.test${path}`, { ...init, headers: { Cookie: cookie, ...(init.headers ?? {}) } }), env, exec);
type Raw = { prepare: (sql: string) => { all: (...a: unknown[]) => unknown[] } };
const raw = (env: Env): Raw => (env.DB as unknown as { raw: Raw }).raw;
type Block = { type: string; text?: string; data?: string; mimeType?: string };
const blocks = (result: unknown): Block[] => (result as { content: Block[] }).content;
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 9, 9]);

/** A stand-in for the headless browser: records what the capture session may and may not read. */
function probe(env: Env, other: number) {
  const seen: Record<string, unknown> = {};
  const capture: Capture = async (url, cookie, viewport) => {
    const jar = `${cookie.name}=${cookie.value}`;
    const id = Number(new URL(url).pathname.split('/').pop());
    seen.url = url; seen.viewport = viewport; seen.cookie = jar; seen.domain = cookie.domain;
    seen.me = await (await call(env, '/api/me', jar)).json();
    seen.own = (await call(env, `/api/requests/${id}`, jar)).status;
    seen.other = (await call(env, `/api/requests/${other}`, jar)).status;
    seen.list = (await call(env, '/api/requests', jar)).status;
    seen.users = (await call(env, '/api/admin/users', jar)).status;
    seen.write = (await call(env, `/api/requests/${id}/comments`, jar, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"body":"x"}' })).status;
    seen.projects = ((await (await call(env, '/api/projects', jar)).json()) as { id: string }[]).map((project) => project.id);
    return PNG;
  };
  return { seen, capture };
}

describe('role screenshots (RT-0193 part 2)', () => {
  it('shoots the request page as a scoped, read-only test account and revokes the session', async () => {
    const env = testEnv();
    const own = await createRequest(ctxOf(env, PARTNER), FEATURE);
    const other = await createRequest(ctxOf(env, PARTNER), FEATURE);
    for (const role of ['partner', 'owner'] as const) {
      const { seen, capture } = probe(env, other.id);
      const result = blocks(await callInspectTool(env, 'role_screenshot', { id: `RT-${own.id}`, role }, capture));
      expect(result[1]).toMatchObject({ type: 'image', mimeType: 'image/png' });
      expect(JSON.parse(result[0]!.text!)).toMatchObject({ role, test_account: `ai-shot-${role}@test.rt.hubsite.example`, viewport: 'desktop' });
      expect(seen).toMatchObject({ url: `https://rt.test/r/${own.id}`, domain: 'rt.test', own: 200, other: 403, list: 403, users: 403, write: 403 });
      expect(seen.me).toMatchObject({ user: { role }, billing: false });
      expect(seen.projects).toEqual([FEATURE.project_id]);
      // Revoked as soon as the shot is taken.
      expect((await call(env, '/api/me', String(seen.cookie))).status).toBe(401);
    }
    expect(raw(env).prepare("SELECT tool, attachment_id FROM inspect_reads WHERE tool = 'role_screenshot' ORDER BY id").all())
      .toEqual([{ tool: 'role_screenshot', attachment_id: 'partner' }, { tool: 'role_screenshot', attachment_id: 'owner' }]);
  });

  it('refuses bad arguments, unknown requests and a hub without a browser', async () => {
    const env = testEnv();
    const own = await createRequest(ctxOf(env, PARTNER), FEATURE);
    const text = async (args: Record<string, unknown>, capture?: Capture) => JSON.parse(blocks(await callInspectTool(env, 'role_screenshot', args, capture))[0]!.text!);
    expect(await text({ id: String(own.id), role: 'viewer' })).toMatchObject({ code: 'INVALID' });
    expect(await text({ id: String(own.id), role: 'owner' })).toMatchObject({ code: 'UNAVAILABLE' });
    expect(await text({ id: '99999', role: 'owner' }, async () => PNG)).toMatchObject({ code: 'NOT_FOUND' });
    expect(await text({ id: String(own.id), role: 'owner' }, async () => { throw new Error('boom'); })).toMatchObject({ code: 'CAPTURE_FAILED' });
    expect(raw(env).prepare("SELECT COUNT(*) AS n FROM sessions WHERE scope_request_id IS NOT NULL AND revoked_at IS NULL").all()).toEqual([{ n: 0 }]);
  });

  it('a test account cannot sign in any other way', async () => {
    const env = testEnv();
    await expect(userActor(env, 'ai-shot-owner@test.rt.hubsite.example')).rejects.toMatchObject({ code: 'NOT_INVITED' });
  });
});
