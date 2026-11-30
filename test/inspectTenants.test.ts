import { describe, expect, it } from 'vitest';
import type { Env } from '../src/env';
import { INSPECT_TOOLS } from '../src/mcp/inspect';
import { callTenantTool } from '../src/mcp/inspectTenants';
import type { LibraryClient } from '../src/services/libraryClient';
import { handoverProject } from '../src/services/opsChannel';
import { createRequest } from '../src/services/requests';
import { FEATURE, OWNER, PARTNER, ctxOf, testEnv } from './d1';

/** RT-0283: the customer map of the inspection console (for RT-0271). The documents dry run left with the form (RT-1690). */

type Raw = { prepare: (sql: string) => { all: (...a: unknown[]) => unknown[] } };
const raw = (env: Env): Raw => (env.DB as unknown as { raw: Raw }).raw;
const body = (result: unknown) => JSON.parse((result as { content: Array<{ text?: string }> }).content[0]!.text!);
const VAULT_KEY = btoa(String.fromCharCode(...new Uint8Array(32).map((_, i) => i + 1)));
const TENANTS = [{ tenant_id: 'hotel-b', name: 'Khách sạn B', hosts: ['b.example'], plan: 'pro' }, { tenant_id: 'hotel-a', name: 'Khách sạn A' }];
const client: LibraryClient = { call: async (_channel, tool) => { if (tool !== 'library_tenants') throw new Error(tool); return { tenants: TENANTS }; } };

async function withChannel(): Promise<Env> {
  const env = testEnv({ OPS_VAULT_KEY: VAULT_KEY } as Partial<Env>);
  await handoverProject(ctxOf(env, OWNER), {
    project_id: 'pad-order', mcp_url: 'https://ops.acme.example.com/mcp', mcp_token: 'root-key-SECRET-12345',
    read_tools: ['library_overview', 'library_tenants'], write_tools: [], summary: 'Dự án thử.', runbook: 'Thư viện.', changes: 'Thêm.',
  });
  return env;
}

describe('customer map (RT-0283)', () => {
  it('is offered by the console, and the form dry runs are not', () => {
    const names = INSPECT_TOOLS.map((tool) => tool.name);
    expect(names).toContain('project_tenants');
    expect(names).not.toContain('documents_screenshot');
    expect(names).not.toContain('voice_screenshot');
  });

  it('gives id and name only, the customers saved on requests and on the named request', async () => {
    const env = await withChannel();
    const own = await createRequest(ctxOf(env, PARTNER), { ...FEATURE, project_id: 'pad-order', tenant_id: 'hotel-a', tenant_name: 'Khách sạn A' });
    await createRequest(ctxOf(env, PARTNER), { ...FEATURE, project_id: 'pad-order' });
    const result = body(await callTenantTool(env, 'project_tenants', own.id, { project: 'pad-order' }, client));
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
    const result = body(await callTenantTool(env, 'project_tenants', null, { project: 'site-backup' }, client));
    expect(result.customer_list).toEqual({ available: false, count: 0, tenants: [] });
    expect(result.request).toBeUndefined();
    expect(body(await callTenantTool(env, 'project_tenants', null, { project: 'nope' }, client))).toMatchObject({ code: 'NOT_FOUND' });
    expect(body(await callTenantTool(env, 'project_tenants', null, {}, client))).toMatchObject({ code: 'INVALID' });
  });
});
