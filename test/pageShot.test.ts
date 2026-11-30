import { describe, expect, it } from 'vitest';
import worker from '../src/index';
import type { Env } from '../src/env';
import { INSPECT_TOOLS, callInspectTool } from '../src/mcp/inspect';
import { createRequest } from '../src/services/requests';
import { pagePath, type PageCapture, type PageSeen } from '../src/services/pageShot';
import { FEATURE, PARTNER, ctxOf, testEnv } from './d1';

/** RT-0284: page shots (form, list, request) and the request / project lists of the inspection console. */

const exec = { waitUntil: (work: Promise<unknown>) => { void work.catch(() => undefined); }, passThroughOnException() {} };
const call = (env: Env, path: string, cookie: string, init: RequestInit = {}) =>
  (worker as { fetch: (r: Request, e: unknown, c: unknown) => Promise<Response> }).fetch(
    new Request(`https://rt.test${path}`, { ...init, headers: { Cookie: cookie, ...(init.headers ?? {}) } }), env, exec);
type Raw = { prepare: (sql: string) => { all: (...a: unknown[]) => unknown[] } };
const raw = (env: Env): Raw => (env.DB as unknown as { raw: Raw }).raw;
type Block = { type: string; text?: string; data?: string; mimeType?: string };
const blocks = (result: unknown): Block[] => (result as { content: Block[] }).content;
const body = (result: unknown) => JSON.parse(blocks(result)[0]!.text!);
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2]);
const SEEN: PageSeen = { path: '/new?project=pad-order', headings: ['Dự án', 'Khách hàng (tenant)'], choices: [], buttons: [], rows: [], notes: [], text: 'Dự án' };

function probe(env: Env, other: number) {
  const seen: Record<string, unknown> = {};
  const capture: PageCapture = async (url, cookie) => {
    const jar = `${cookie.name}=${cookie.value}`;
    seen.url = url; seen.cookie = jar;
    seen.me = await (await call(env, '/api/me', jar)).json();
    seen.list = (await call(env, '/api/requests', jar)).status;
    seen.paged = (await call(env, '/api/requests?limit=50', jar)).status;
    seen.counts = (await call(env, '/api/requests/counts', jar)).status;
    seen.today = (await call(env, '/api/today', jar)).status;
    seen.todayEdit = (await call(env, '/api/today/refresh', jar, { method: 'POST' })).status;
    seen.views = (await call(env, '/api/me/views', jar)).status;
    seen.tenants = (await call(env, '/api/projects/pad-order/tenants', jar)).status;
    seen.other = (await call(env, `/api/requests/${other}`, jar)).status;
    seen.users = (await call(env, '/api/admin/users', jar)).status;
    seen.write = (await call(env, '/api/requests', jar, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).status;
    return { png: PNG, seen: SEEN };
  };
  return { seen, capture };
}

describe('page screenshots (RT-0284)', () => {
  it('builds the page paths with their presets', () => {
    expect(pagePath('form', 7, { project: 'pad-order', tenant: 'x' })).toBe('/new?project=pad-order');
    expect(pagePath('form', 7, {})).toBe('/new');
    expect(pagePath('list', 7, { project: 'pad-order', tenant: 'platform' })).toBe('/?project=pad-order&tenant=platform&kpi=all');
    expect(pagePath('list', 7, { kpi: 'open' })).toBe('/?kpi=open');
    expect(pagePath('request', 7, { project: 'pad-order' })).toBe('/r/7');
    expect(pagePath('app', 7, { project: 'pad-order' })).toBe('/app');
    expect(pagePath('customers', 7, {})).toBe('/customers');
    expect(pagePath('customers', 7, { customer: 'blue-bay-resort' })).toBe('/customers/blue-bay-resort');
  });

  it('shoots the form and list with a page session that reads the list and customers, writes nothing, and is revoked', async () => {
    const env = testEnv();
    const own = await createRequest(ctxOf(env, PARTNER), FEATURE);
    for (const page of ['form', 'list'] as const) {
      const { seen, capture } = probe(env, 999);
      const result = blocks(await callInspectTool(env, 'page_screenshot', { id: `RT-${own.id}`, role: 'partner', page, project: 'pad-order' }, undefined, undefined, capture));
      expect(result[1]).toMatchObject({ type: 'image', mimeType: 'image/png' });
      expect(JSON.parse(result[0]!.text!)).toMatchObject({ role: 'partner', page, seen: SEEN, test_account: 'ai-shot-partner@test.rt.hubsite.example' });
      expect(seen).toMatchObject({ list: 200, paged: 200, counts: 200, today: 403, todayEdit: 403, views: 200, tenants: 200, other: 403, users: 403, write: 403 });
      expect(String(seen.url)).toBe(page === 'form' ? 'https://rt.test/new?project=pad-order' : 'https://rt.test/?project=pad-order&kpi=all');
      expect((await call(env, '/api/me', String(seen.cookie))).status).toBe(401);
    }
    expect(raw(env).prepare("SELECT tool, attachment_id FROM inspect_reads WHERE tool = 'page_screenshot' ORDER BY id").all())
      .toEqual([{ tool: 'page_screenshot', attachment_id: 'form:partner' }, { tool: 'page_screenshot', attachment_id: 'list:partner' }]);
  });

  it('lets an owner page shot read the "Hôm nay" box but not refresh it (RT-0518 A2)', async () => {
    const env = testEnv();
    const own = await createRequest(ctxOf(env, PARTNER), FEATURE);
    const { seen, capture } = probe(env, 999);
    await callInspectTool(env, 'page_screenshot', { id: `RT-${own.id}`, role: 'owner', page: 'list' }, undefined, undefined, capture);
    expect(seen).toMatchObject({ today: 200, todayEdit: 403, write: 403 });
    expect(raw(env).prepare("SELECT key FROM settings WHERE key LIKE 'today_box%'").all()).toEqual([]);
  });

  it('scopes the session to the chosen project\'s organisation', async () => {
    const env = testEnv();
    const own = await createRequest(ctxOf(env, PARTNER), FEATURE);
    const { seen, capture } = probe(env, 999);
    await callInspectTool(env, 'page_screenshot', { id: String(own.id), role: 'partner', page: 'form', project: 'site-backup' }, undefined, undefined, capture);
    expect(JSON.stringify(seen.me)).toContain('"sr"');
  });

  it('shoots the library as a test organisation admin of the chosen organisation, reads only (RT-0228)', async () => {
    const env = testEnv();
    const own = await createRequest(ctxOf(env, PARTNER), FEATURE);
    const seen: Record<string, unknown> = {};
    const capture: PageCapture = async (url, cookie) => {
      const jar = `${cookie.name}=${cookie.value}`;
      seen.url = url;
      seen.cookie = jar;
      const index = await call(env, '/api/library', jar);
      seen.index = index.status;
      const data = (await index.json()) as { org_admin?: boolean; projects?: Array<{ org: string }> };
      seen.admin = data.org_admin;
      seen.orgs = [...new Set((data.projects ?? []).map((p) => p.org))];
      seen.audit = (await call(env, '/api/library/audit', jar)).status;
      seen.stepup = (await call(env, '/api/library/stepup', jar)).status;
      seen.person = (await call(env, '/api/library/people/someone%40x.vn', jar)).status;
      seen.list = (await call(env, '/api/requests', jar)).status;
      const post = (path: string) => call(env, path, jar, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: 'https://rt.test' }, body: '{}' });
      seen.action = (await post('/api/library/pad-order/actions')).status;
      seen.code = (await post('/api/library/stepup/code')).status;
      seen.revoke = (await post('/api/library/sessions/revoke')).status;
      return { png: PNG, seen: SEEN };
    };
    const result = body(await callInspectTool(env, 'page_screenshot', { id: String(own.id), role: 'partner', page: 'library', org: 'acme' }, undefined, undefined, capture));
    expect(result).toMatchObject({ page: 'library', test_account: 'ai-shot-orgadmin@test.rt.hubsite.example', url: 'https://rt.test/library' });
    expect(seen).toMatchObject({ index: 200, admin: true, orgs: ['acme'], audit: 200, stepup: 200, person: 403, list: 403, action: 403, code: 403, revoke: 403 });
    expect((await call(env, '/api/me', String(seen.cookie))).status).toBe(401);
    expect(pagePath('library', 7, { project: 'pad-order', tab: 'platform' })).toBe('/library/pad-order?tab=platform');
    expect(pagePath('library', 7, { project: 'pad-order', tab: 'overview' })).toBe('/library/pad-order');
    const run = async (args: Record<string, unknown>) => body(await callInspectTool(env, 'page_screenshot', { id: String(own.id), role: 'partner', page: 'library', ...args }, undefined, undefined, capture));
    expect(await run({ org: 'nowhere' })).toMatchObject({ code: 'NOT_FOUND' });
    expect(await run({ project: 'pad-order', tab: 'secrets' })).toMatchObject({ code: 'INVALID' });
  });

  it('a page shot session of the form cannot read the library', async () => {
    const env = testEnv();
    const own = await createRequest(ctxOf(env, PARTNER), FEATURE);
    let library = 0;
    await callInspectTool(env, 'page_screenshot', { id: String(own.id), role: 'partner', page: 'form' }, undefined, undefined, async (_url, cookie) => {
      library = (await call(env, '/api/library', `${cookie.name}=${cookie.value}`)).status;
      return { png: PNG, seen: SEEN };
    });
    expect(library).toBe(403);
  });

  it('a role shot session still cannot read the list', async () => {
    const env = testEnv();
    const own = await createRequest(ctxOf(env, PARTNER), FEATURE);
    let list = 0;
    await callInspectTool(env, 'role_screenshot', { id: String(own.id), role: 'partner' }, async (_url, cookie) => {
      list = (await call(env, '/api/requests', `${cookie.name}=${cookie.value}`)).status;
      return PNG;
    });
    expect(list).toBe(403);
  });

  it('refuses bad arguments, unknown requests or projects and a hub without a browser', async () => {
    const env = testEnv();
    const own = await createRequest(ctxOf(env, PARTNER), FEATURE);
    const run = async (args: Record<string, unknown>, capture?: PageCapture) => body(await callInspectTool(env, 'page_screenshot', args, undefined, undefined, capture));
    const ok: PageCapture = async () => ({ png: PNG, seen: SEEN });
    expect(await run({ id: String(own.id), role: 'owner', page: 'admin' })).toMatchObject({ code: 'INVALID' });
    expect(await run({ id: String(own.id), role: 'owner', page: 'form', project: 'Bad Id!' })).toMatchObject({ code: 'INVALID' });
    expect(await run({ role: 'owner', page: 'form' }, ok)).toMatchObject({ code: 'INVALID' });
    expect(await run({ id: String(own.id), role: 'owner', page: 'form' })).toMatchObject({ code: 'UNAVAILABLE' });
    expect(await run({ id: '99999', role: 'owner', page: 'form' }, ok)).toMatchObject({ code: 'NOT_FOUND' });
    expect(await run({ id: String(own.id), role: 'owner', page: 'form', project: 'no-such' }, ok)).toMatchObject({ code: 'NOT_FOUND' });
    expect(await run({ id: String(own.id), role: 'owner', page: 'list' }, async () => { throw new Error('boom'); })).toMatchObject({ code: 'CAPTURE_FAILED' });
    expect(raw(env).prepare('SELECT COUNT(*) AS n FROM sessions WHERE scope_request_id IS NOT NULL AND revoked_at IS NULL').all()).toEqual([{ n: 0 }]);
  });
});

describe('request and project lists (RT-0284)', () => {
  it('lists requests by project and customer, with counts per customer', async () => {
    const env = testEnv();
    const ctx = ctxOf(env, PARTNER);
    const a = await createRequest(ctx, { ...FEATURE, tenant_id: 'hotel-a', tenant_name: 'Khách sạn A' });
    await createRequest(ctx, FEATURE);
    await createRequest(ctx, FEATURE);
    const all = body(await callInspectTool(env, 'list_requests', { project: 'pad-order' }));
    expect(all.count).toBe(3);
    expect(all.per_customer).toEqual([
      { tenant_id: 'platform', tenant_name: 'Cả platform', requests: 2 },
      { tenant_id: 'hotel-a', tenant_name: 'Khách sạn A', requests: 1 },
    ]);
    const one = body(await callInspectTool(env, 'list_requests', { project: 'pad-order', tenant: 'hotel-a' }));
    expect(one.requests).toHaveLength(1);
    expect(one.requests[0]).toMatchObject({ id: a.id, tenant_id: 'hotel-a', tenant_name: 'Khách sạn A', project_kind: 'saas' });
    expect(body(await callInspectTool(env, 'list_requests', { tenant: 'platform', limit: 1 })).requests).toHaveLength(1);
    expect(body(await callInspectTool(env, 'list_requests', { status: 'nope' }))).toMatchObject({ code: 'INVALID' });
    expect(body(await callInspectTool(env, 'list_requests', { tenant: 'bad id!' }))).toMatchObject({ code: 'INVALID' });
  });

  it('lists projects with their kind, and the tools are on the console', async () => {
    const env = testEnv();
    const { projects } = body(await callInspectTool(env, 'list_projects', {}));
    expect(projects).toContainEqual({ id: 'pad-order', name: 'Acme PDA Order', org: 'acme', kind: 'saas' });
    expect(INSPECT_TOOLS.map((t) => t.name)).toEqual(expect.arrayContaining(['page_screenshot', 'list_requests', 'list_projects']));
    expect(raw(env).prepare("SELECT request_id, tool FROM inspect_reads WHERE tool = 'list_projects'").all()).toEqual([{ request_id: 0, tool: 'list_projects' }]);
  });
});

describe('app page shot (RT-0389)', () => {
  it('shoots /app with a page session that only reads what the page needs and is revoked', async () => {
    const env = testEnv();
    const own = await createRequest(ctxOf(env, PARTNER), FEATURE);
    const { seen, capture } = probe(env, 999);
    const result = blocks(await callInspectTool(env, 'page_screenshot', { id: `RT-${own.id}`, role: 'partner', page: 'app' }, undefined, undefined, capture));
    expect(JSON.parse(result[0]!.text!)).toMatchObject({ page: 'app', url: 'https://rt.test/app' });
    expect(seen.me).toMatchObject({ user: { email: 'ai-shot-partner@test.rt.hubsite.example' } });
    expect(seen.users).toBe(403);
    expect(seen.write).toBe(403);
    expect(raw(env).prepare('SELECT revoked_at FROM sessions WHERE email = ?').all('ai-shot-partner@test.rt.hubsite.example')).toEqual([expect.objectContaining({ revoked_at: expect.any(String) })]);
  });
});
