import { describe, expect, it } from 'vitest';
import worker from '../src/index';
import type { Env } from '../src/env';
import { INSPECT_TOOLS, callInspectTool } from '../src/mcp/inspect';
import { callDocumentTool } from '../src/mcp/inspectDocuments';
import { createCaptureSession } from '../src/sessions';
import type { DocumentsCapture, DocumentsObservation } from '../src/services/documentsShot';
import type { LibraryClient } from '../src/services/libraryClient';
import { handoverProject } from '../src/services/opsChannel';
import { createRequest } from '../src/services/requests';
import { FEATURE, OWNER, PARTNER, ctxOf, testEnv } from './d1';

/** RT-0283: the documents dry run and the customer map of the inspection console (for RT-0271). */

const exec = { waitUntil: (work: Promise<unknown>) => { void work.catch(() => undefined); }, passThroughOnException() {} };
const call = (env: Env, path: string, cookie: string, init: RequestInit = {}) =>
  (worker as { fetch: (r: Request, e: unknown, c: unknown) => Promise<Response> }).fetch(
    new Request(`https://rt.test${path}`, { ...init, headers: { Cookie: cookie, ...(init.headers ?? {}) } }), env, exec);
type Raw = { prepare: (sql: string) => { all: (...a: unknown[]) => unknown[] }; exec: (sql: string) => void };
const raw = (env: Env): Raw => (env.DB as unknown as { raw: Raw }).raw;
type Block = { type: string; text?: string; data?: string; mimeType?: string };
const blocks = (result: unknown): Block[] => (result as { content: Block[] }).content;
const body = (result: unknown) => JSON.parse(blocks(result)[0]!.text!);
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2]);
const VAULT_KEY = btoa(String.fromCharCode(...new Uint8Array(32).map((_, i) => i + 1)));
const TENANTS = [{ tenant_id: 'hotel-b', name: 'Khách sạn B', hosts: ['b.example'], plan: 'pro' }, { tenant_id: 'hotel-a', name: 'Khách sạn A' }];
const client: LibraryClient = { call: async (_channel, tool) => { if (tool !== 'library_tenants') throw new Error(tool); return { tenants: TENANTS }; } };
const SEEN: DocumentsObservation = {
  tenant_field: { shown: true, options: ['Để trợ lý tự xác định', 'Khách sạn A', 'Khách sạn B'] }, calls: [], error: '',
  drafts: [{ title: 'In phiếu món riêng', project_id: 'pad-order', tenant_id: 'hotel-a', tenant_name: 'Khách sạn A', type: 'feature', ready: true }],
  page: { path: '/documents', headings: [], choices: [], buttons: [], rows: [], notes: [], text: '' },
};

async function withChannel(): Promise<Env> {
  const env = testEnv({ OPS_VAULT_KEY: VAULT_KEY } as Partial<Env>);
  await handoverProject(ctxOf(env, OWNER), {
    project_id: 'pad-order', mcp_url: 'https://ops.acme.example.com/mcp', mcp_token: 'root-key-SECRET-12345',
    read_tools: ['library_overview', 'library_tenants'], write_tools: [], summary: 'Dự án thử.', runbook: 'Thư viện.', changes: 'Thêm.',
  });
  return env;
}

describe('documents dry run (RT-0283)', () => {
  it('is offered by the console', () => {
    expect(INSPECT_TOOLS.map((tool) => tool.name)).toEqual(expect.arrayContaining(['documents_screenshot', 'project_tenants']));
  });

  it('runs as the sender test account: reads customers, may analyse, cannot create or read others, and is revoked', async () => {
    const env = testEnv();
    const own = await createRequest(ctxOf(env, PARTNER), FEATURE);
    const seen: Record<string, unknown> = {};
    const capture: DocumentsCapture = async (url, cookie, _viewport, choice) => {
      const jar = `${cookie.name}=${cookie.value}`;
      seen.url = url; seen.cookie = jar; seen.choice = choice;
      seen.me = await (await call(env, '/api/me', jar)).json();
      seen.tenants = (await call(env, '/api/projects/pad-order/tenants', jar)).status;
      const form = new FormData();
      form.append('files', new File(['x'], 'a.txt', { type: 'text/plain' }));
      seen.analyze = (await call(env, '/api/intake/analyze', jar, { method: 'POST', body: form, headers: { Origin: 'https://rt.test' } })).status;
      seen.create = (await call(env, '/api/requests', jar, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: 'https://rt.test' }, body: '{}' })).status;
      seen.users = (await call(env, '/api/admin/users', jar)).status;
      seen.customers = (await call(env, '/api/customers', jar)).status;
      seen.customerSave = (await call(env, '/api/customers', jar, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: 'https://rt.test' }, body: '{}' })).status;
      return { png: PNG, seen: SEEN };
    };
    const before = raw(env).prepare('SELECT COUNT(*) AS n FROM requests').all();
    const result = blocks(await callInspectTool(env, 'documents_screenshot', { id: `RT-${own.id}`, project: 'pad-order', tenant: 'hotel-a' }, undefined, undefined, undefined, capture));
    expect(result[1]).toMatchObject({ type: 'image', mimeType: 'image/png' });
    expect(JSON.parse(result[0]!.text!)).toMatchObject({ role: 'partner', test_account: 'ai-shot-partner@test.rt.hubsite.example', chosen: { project: 'pad-order', tenant: 'hotel-a' }, seen: SEEN });
    expect(seen.url).toBe('https://rt.test/documents');
    expect(seen.choice).toMatchObject({ project: 'pad-order', tenant: 'hotel-a' });
    expect((seen.me as { user: { role: string } }).user.role).toBe('partner');
    expect(seen).toMatchObject({ tenants: 200, create: 403, users: 403, customers: 200, customerSave: 403 });
    expect(seen.analyze).not.toBe(403); // AI is off in tests (503); the door itself is open to the dry run.
    expect(raw(env).prepare('SELECT COUNT(*) AS n FROM requests').all()).toEqual(before);
    expect((await call(env, '/api/me', String(seen.cookie))).status).toBe(401);
    expect(raw(env).prepare("SELECT tool, attachment_id FROM inspect_reads WHERE tool = 'documents_screenshot'").all())
      .toEqual([{ tool: 'documents_screenshot', attachment_id: 'pad-order:hotel-a' }]);
  });

  it('keeps the analysis closed to a role shot session', async () => {
    const env = testEnv();
    const own = await createRequest(ctxOf(env, PARTNER), FEATURE);
    const session = await createCaptureSession(env, 'ai-shot-partner@test.rt.hubsite.example', own.id, 'acme', 'thử');
    const form = new FormData();
    form.append('files', new File(['x'], 'a.txt', { type: 'text/plain' }));
    expect((await call(env, '/api/intake/analyze', `rt_session=${session.token}`, { method: 'POST', body: form, headers: { Origin: 'https://rt.test' } })).status).toBe(403);
  });

  it('refuses bad arguments, an unknown project, and has no browser in tests', async () => {
    const env = testEnv();
    const own = await createRequest(ctxOf(env, PARTNER), FEATURE);
    const id = `RT-${own.id}`;
    expect(body(await callInspectTool(env, 'documents_screenshot', { id, tenant: 'hotel-a' }))).toMatchObject({ code: 'INVALID' });
    expect(body(await callInspectTool(env, 'documents_screenshot', { id, project: 'Bad Id' }))).toMatchObject({ code: 'INVALID' });
    expect(body(await callInspectTool(env, 'documents_screenshot', { id, project: 'pad-order' }))).toMatchObject({ code: 'UNAVAILABLE' });
    const never: DocumentsCapture = async () => { throw new Error('not reached'); };
    expect(body(await callInspectTool(env, 'documents_screenshot', { id, project: 'nope' }, undefined, undefined, undefined, never))).toMatchObject({ code: 'NOT_FOUND' });
    expect(body(await callInspectTool(env, 'documents_screenshot', {}))).toMatchObject({ code: 'INVALID' });
  });
});

describe('customer map (RT-0283)', () => {
  it('gives id and name only, the customers saved on requests and on the named request', async () => {
    const env = await withChannel();
    const own = await createRequest(ctxOf(env, PARTNER), { ...FEATURE, project_id: 'pad-order', tenant_id: 'hotel-a', tenant_name: 'Khách sạn A' });
    await createRequest(ctxOf(env, PARTNER), { ...FEATURE, project_id: 'pad-order' });
    const result = body(await callDocumentTool(env, 'project_tenants', own.id, { project: 'pad-order' }, undefined, client));
    expect(result.project).toEqual({ id: 'pad-order', name: 'Acme PDA Order', kind: 'saas' });
    expect(result.customer_list).toEqual({ available: true, count: 2, tenants: [{ tenant_id: 'hotel-a', name: 'Khách sạn A' }, { tenant_id: 'hotel-b', name: 'Khách sạn B' }] });
    expect(result.saved_on_requests).toEqual(expect.arrayContaining([
      { tenant_id: 'hotel-a', tenant_name: 'Khách sạn A', requests: 1 }, { tenant_id: 'platform', tenant_name: 'Cả platform', requests: 1 },
    ]));
    expect(result.request).toEqual({ code: `RT-${String(own.id).padStart(4, '0')}`, project_id: 'pad-order', tenant_id: 'hotel-a', tenant_name: 'Khách sạn A' });
    expect(JSON.stringify(result)).not.toContain('b.example');
    expect(raw(env).prepare("SELECT request_id, tool, attachment_id FROM inspect_reads WHERE tool = 'project_tenants'").all())
      .toEqual([{ request_id: own.id, tool: 'project_tenants', attachment_id: 'pad-order' }]);
  });

  it('says when a project has no customer list, and refuses unknown projects', async () => {
    const env = testEnv();
    const result = body(await callDocumentTool(env, 'project_tenants', null, { project: 'site-backup' }, undefined, client));
    expect(result.customer_list).toEqual({ available: false, count: 0, tenants: [] });
    expect(result.request).toBeUndefined();
    expect(body(await callDocumentTool(env, 'project_tenants', null, { project: 'nope' }, undefined, client))).toMatchObject({ code: 'NOT_FOUND' });
    expect(body(await callDocumentTool(env, 'project_tenants', null, {}, undefined, client))).toMatchObject({ code: 'INVALID' });
  });
});
