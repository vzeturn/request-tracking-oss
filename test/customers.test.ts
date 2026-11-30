import { describe, expect, it } from 'vitest';
import { callTool } from '../src/mcp/tools';
import { getCustomer, linkCustomerTenant, listCustomers, saveCustomer } from '../src/services/customers';
import { AGENT, OWNER, PARTNER, VIEWER, ctxOf, testEnv } from './d1';

/** RT-0321: one customer registry every project follows. */

const BLUEBAY = {
  id: 'blue-bay-resort', name: 'Blue Bay Resort', org: 'acme', aliases: ['Blue Bay', 'BLUE BAY BAY'],
  profile: { kind: 'resort', province: 'Lâm Đồng', website: 'https://bluebayresort.com', phones: ['+84 252 222 0222', '+84 252 222 0222'] },
  sources: { '*': { source: 'https://bluebayresort.com', confidence: 'high' } },
};

describe('customer registry (RT-0321)', () => {
  it('creates a draft from the AI with sources and finds it without accents', async () => {
    const env = testEnv();
    const saved = await saveCustomer(ctxOf(env, AGENT), BLUEBAY);
    expect(saved).toMatchObject({ id: 'blue-bay-resort', status: 'draft', profile: { phones: ['+84 252 222 0222'] } });
    expect(saved.sources.website).toMatchObject({ source: 'https://bluebayresort.com', confidence: 'high', by: AGENT.name });
    expect((await listCustomers(ctxOf(env, OWNER), 'blue bay')).map((c) => c.id)).toEqual(['blue-bay-resort']);
    expect(await listCustomers(ctxOf(env, OWNER), 'harbor')).toEqual([]);
  });

  it('merges: given fields replace, null removes, others stay; owner facts are confirmed', async () => {
    const env = testEnv();
    await saveCustomer(ctxOf(env, AGENT), BLUEBAY);
    const merged = await saveCustomer(ctxOf(env, OWNER), { id: 'blue-bay-resort', profile: { tax_code: '3400123456', province: null }, status: 'confirmed' });
    expect(merged.profile).toMatchObject({ tax_code: '3400123456', website: 'https://bluebayresort.com' });
    expect(merged.profile.province).toBeUndefined();
    expect(merged.sources.tax_code).toMatchObject({ confidence: 'confirmed', source: 'chủ dự án' });
    expect(merged).toMatchObject({ status: 'confirmed', name: 'Blue Bay Resort', aliases: ['Blue Bay', 'BLUE BAY BAY'] });
  });

  it('refuses unknown fields, bad ids and writes from partners', async () => {
    const env = testEnv();
    await expect(saveCustomer(ctxOf(env, AGENT), { ...BLUEBAY, profile: { ceo_passport: 'x' } })).rejects.toMatchObject({ code: 'INVALID' });
    await expect(saveCustomer(ctxOf(env, AGENT), { ...BLUEBAY, id: 'Blue Bay' })).rejects.toMatchObject({ code: 'INVALID' });
    await expect(saveCustomer(ctxOf(env, PARTNER), BLUEBAY)).rejects.toMatchObject({ status: 403 });
  });

  it('links tenants of several projects and resolves a tenant to its customer', async () => {
    const env = testEnv();
    await saveCustomer(ctxOf(env, AGENT), BLUEBAY);
    await linkCustomerTenant(ctxOf(env, AGENT), { customer_id: 'blue-bay-resort', project_id: 'pad-order', tenant_id: 'bluebay', tenant_name: 'Blue Bay' });
    const byTenant = await getCustomer(ctxOf(env, PARTNER), { project_id: 'pad-order', tenant_id: 'bluebay' });
    expect(byTenant.links).toEqual([{ project_id: 'pad-order', tenant_id: 'bluebay', tenant_name: 'Blue Bay' }]);
    expect((await listCustomers(ctxOf(env, OWNER), '', 'pad-order'))).toHaveLength(1);
    expect((await listCustomers(ctxOf(env, OWNER), '', 'site-backup'))).toHaveLength(0);
    await expect(linkCustomerTenant(ctxOf(env, AGENT), { customer_id: 'blue-bay-resort', project_id: 'nope', tenant_id: 'x' })).rejects.toMatchObject({ code: 'INVALID' });
    const unlinked = await linkCustomerTenant(ctxOf(env, AGENT), { customer_id: 'blue-bay-resort', project_id: 'pad-order', tenant_id: 'bluebay', remove: true });
    expect(unlinked.links).toEqual([]);
  });

  it('shows a partner only their organisation\'s customers, never the owner-only ones', async () => {
    const env = testEnv();
    await saveCustomer(ctxOf(env, AGENT), BLUEBAY);
    await saveCustomer(ctxOf(env, OWNER), { id: 'private-lead', name: 'Khách riêng', org: '' });
    expect((await listCustomers(ctxOf(env, PARTNER))).map((c) => c.id)).toEqual(['blue-bay-resort']);
    expect((await listCustomers(ctxOf(env, VIEWER))).map((c) => c.id)).toEqual(['blue-bay-resort']);
    await expect(getCustomer(ctxOf(env, PARTNER), { id: 'private-lead' })).rejects.toMatchObject({ status: 404 });
    expect((await listCustomers(ctxOf(env, { ...PARTNER, org: undefined })))).toEqual([]);
  });

  it('is reachable over MCP', async () => {
    const env = testEnv();
    const ctx = ctxOf(env, AGENT);
    expect((await callTool(env, ctx, 'save_customer', BLUEBAY)).isError).toBeUndefined();
    const found = await callTool(env, ctx, 'list_customers', { query: 'BLUE BAY' });
    expect(JSON.parse((found.content[0] as { text: string }).text)[0].name).toBe('Blue Bay Resort');
  });
});
