import { describe, expect, it } from 'vitest';
import { CLOUD_TOOLS } from '../src/mcp/cloudTools';
import { AGENT, PARTNER, ctxOf, testEnv } from './d1';

// RT-1119: key registry, find_key and the Cloudflare account list.

const CLOUD = { ...AGENT, id: 'agent:cloud', name: 'AI (cloud)' };
const KEY = btoa(String.fromCharCode(...new Uint8Array(32).fill(9)));
const setKit = CLOUD_TOOLS.find((t) => t.name === 'set_cloud_kit')!;
const find = CLOUD_TOOLS.find((t) => t.name === 'find_key')!;
const ACCOUNT = 'a'.repeat(32);

async function world() {
  const env = testEnv({ OPS_VAULT_KEY: KEY } as never);
  const ctx = ctxOf(env, CLOUD);
  return { env, ctx };
}

describe('key registry (RT-1119)', () => {
  it('stores a description next to each key, lists the undescribed ones, and never returns a value', async () => {
    const { ctx } = await world();
    const first = await setKit.run(ctx, {
      project_id: 'pad-order', secrets: { HUB_MCP_ACCESS_CLIENT_ID: 'id-value', GH_TOKEN: 'gh-value' }, merge: true,
      meta: { HUB_MCP_ACCESS_CLIENT_ID: { provider: 'cloudflare', account_id: ACCOUNT, resource: 'rt-hub-mcp-callers', purpose: 'Access service token for the hub MCP', used_where: 'header CF-Access-Client-Id' } },
    }) as { names: string[]; missing_meta: string[] };
    expect(first.names).toEqual(['GH_TOKEN', 'HUB_MCP_ACCESS_CLIENT_ID']);
    expect(first.missing_meta).toEqual(['GH_TOKEN']);
    const found = await find.run(ctx, { term: 'service token' }) as { keys: Record<string, string>[] };
    expect(found.keys).toHaveLength(1);
    expect(found.keys[0]).toMatchObject({ name: 'HUB_MCP_ACCESS_CLIENT_ID', account_id: ACCOUNT, resource: 'rt-hub-mcp-callers', last_status: 'unknown' });
    expect(JSON.stringify(found)).not.toContain('id-value');
  });

  it('finds by name with spaces or underscores, matches a key with no description, and filters by project', async () => {
    const { ctx } = await world();
    await setKit.run(ctx, { project_id: 'pad-order', secrets: { HUB_MCP_ACCESS_CLIENT_ID: 'v' }, merge: true });
    const byName = await find.run(ctx, { term: 'hub mcp access' }) as { keys: unknown[] };
    expect(byName.keys).toHaveLength(1);
    expect(((await find.run(ctx, { term: 'HUB_MCP', project_id: 'site-backup' })) as { keys: unknown[] }).keys).toHaveLength(0);
    await expect(find.run(ctx, { term: 'a' })).rejects.toThrow(/at least 2/);
  });

  it('keeps unchanged fields on a partial update, rejects unknown fields, drops a removed key', async () => {
    const { ctx, env } = await world();
    await setKit.run(ctx, { project_id: 'pad-order', secrets: { GH_TOKEN: 'v' }, merge: true, meta: { GH_TOKEN: { provider: 'github', purpose: 'repo reads' } } });
    await setKit.run(ctx, { project_id: 'pad-order', secrets: {}, merge: true, meta: { GH_TOKEN: { used_where: 'env GH_TOKEN' } } });
    const row = await env.DB.prepare('SELECT provider, purpose, used_where FROM kit_key_registry WHERE name = ?').bind('GH_TOKEN').first();
    expect(row).toEqual({ provider: 'github', purpose: 'repo reads', used_where: 'env GH_TOKEN' });
    await expect(setKit.run(ctx, { project_id: 'pad-order', secrets: {}, merge: true, meta: { GH_TOKEN: { password: 'x' } } })).rejects.toThrow(/not a registry field/);
    await expect(setKit.run(ctx, { project_id: 'pad-order', secrets: { NEW_KEY: 'v' }, merge: true, meta: { NEW_KEY: { bad: 'x' } } })).rejects.toThrow(/not a registry field/);
    expect(await env.DB.prepare('SELECT 1 AS x FROM cloud_kits WHERE project_id = ?').bind('pad-order').first()).not.toBeNull();
    const names = (await setKit.run(ctx, { project_id: 'pad-order', secrets: {}, merge: true })) as { names: string[] };
    expect(names.names).not.toContain('NEW_KEY');
    await setKit.run(ctx, { project_id: 'pad-order', secrets: {}, remove: ['GH_TOKEN'] });
    expect(await env.DB.prepare('SELECT 1 AS x FROM kit_key_registry WHERE name = ?').bind('GH_TOKEN').first()).toBeNull();
  });

  it('refuses a partner and serves the Cloudflare account list through find_key', async () => {
    const { ctx, env } = await world();
    await expect(find.run(ctxOf(env, PARTNER), { term: 'token' })).rejects.toThrow(/Only the owner/);
    await expect(setKit.run(ctx, { project_id: 'pad-order', secrets: {}, merge: true, cloudflare_accounts: [{ account_id: 'x' }] })).rejects.toThrow(/32-character/);
    await setKit.run(ctx, { project_id: 'pad-order', secrets: { GH_TOKEN: 'v' }, merge: true, cloudflare_accounts: [{ account_id: ACCOUNT, label: 'rt-main', roles: 'Access, R2' }] });
    const found = await find.run(ctx, { term: 'GH_TOKEN' }) as { cloudflare_accounts: unknown[] };
    expect(found.cloudflare_accounts).toEqual([{ account_id: ACCOUNT, label: 'rt-main', roles: 'Access, R2', note: '' }]);
  });
});
