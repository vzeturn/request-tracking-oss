import { describe, expect, it } from 'vitest';
import { cloudKitLog, cloudSecrets, pullCloudKit, setCloudKit } from '../src/services/cloudPass';
import { supplyFromKits } from '../src/services/capabilityAutoSupply';
import { issueKitKey, readKitWithKey } from '../src/services/kitKeys';
import { effectiveKitNames, sharedScopesOf } from '../src/services/sharedKits';
import { sweepKits } from '../src/services/kitExpirySweep';
import { createRequest } from '../src/services/requests';
import { AGENT, FEATURE, OWNER, PARTNER, ctxOf, testEnv } from './d1';

// RT-1304 (ADR 0148): organisation-wide shared kits layered under each project's own kit.

const KEY = btoa(String.fromCharCode(...new Uint8Array(32).fill(7)));
const CLOUD = { ...AGENT, id: 'agent:cloud', name: 'AI (cloud)' };

async function setup() {
  const env = testEnv({ FILE_LINK_SECRET: 'test-secret', OPS_VAULT_KEY: KEY } as never);
  const owner = ctxOf(env, OWNER);
  const org = String(await env.DB.prepare("SELECT org FROM projects WHERE id = 'pad-order'").first('org'));
  await setCloudKit(owner, '_shared', { GH_TOKEN: 'gh-all', CLOUDFLARE_API_TOKEN: 'cf-all' });
  await setCloudKit(owner, `_org-${org}`, { FLY_ORG_TOKEN: 'org-token', CLOUDFLARE_API_TOKEN: 'cf-org' });
  await setCloudKit(owner, 'pad-order', { PDA_KEY: 'own', GH_TOKEN: 'gh-own' });
  const made = await createRequest(ctxOf(env, PARTNER), FEATURE);
  return { env, owner, org, id: made.id, project: String((await env.DB.prepare('SELECT project_id FROM requests WHERE id = ?').bind(made.id).first('project_id'))) };
}

describe('shared kits', () => {
  it('layers _shared, then the organisation, then the project (own names win) for a session, a kit key and a pull', async () => {
    const { env, owner, org, id, project } = await setup();
    expect(project).toBe('pad-order');
    expect(await sharedScopesOf(env, 'pad-order')).toEqual(['_shared', `_org-${org}`]);
    const want = { GH_TOKEN: 'gh-own', CLOUDFLARE_API_TOKEN: 'cf-org', FLY_ORG_TOKEN: 'org-token', PDA_KEY: 'own' };
    expect((await cloudSecrets(env, id)).secrets).toEqual(want);
    expect((await cloudSecrets(env, id, '', ['FLY_ORG_TOKEN', 'NOPE']))).toEqual({ secrets: { FLY_ORG_TOKEN: 'org-token' }, missing: ['NOPE'] });
    const { token } = await issueKitKey(owner, 'pad-order', 'test');
    expect((await readKitWithKey(env, token)).secrets).toEqual(want);
    expect((await pullCloudKit(ctxOf(env, CLOUD), 'pad-order')).secrets).toEqual(want);
    expect((await pullCloudKit(owner, 'pad-order', [], Date.now(), true)).secrets).toEqual({ PDA_KEY: 'own', GH_TOKEN: 'gh-own' });
    expect(await effectiveKitNames(env, 'pad-order')).toEqual(['CLOUDFLARE_API_TOKEN', 'FLY_ORG_TOKEN', 'GH_TOKEN', 'PDA_KEY']);
    const log = await cloudKitLog(owner, 'pad-order');
    expect(log.names).toEqual(['GH_TOKEN', 'PDA_KEY']);
    expect(log.inherited).toEqual(['CLOUDFLARE_API_TOKEN', 'FLY_ORG_TOKEN', 'GH_TOKEN']);
  });

  it('gives a project with no kit of its own the shared keys, and nothing to an unknown scope', async () => {
    const { env, owner } = await setup();
    const other = String(await env.DB.prepare("SELECT id FROM projects WHERE id <> 'pad-order' AND org <> (SELECT org FROM projects WHERE id = 'pad-order') LIMIT 1").first('id'));
    expect((await pullCloudKit(owner, other)).secrets).toEqual({ GH_TOKEN: 'gh-all', CLOUDFLARE_API_TOKEN: 'cf-all' });
    await expect(setCloudKit(owner, '_org-nope', { A_KEY: 'x' })).rejects.toThrow('Unknown project');
    await expect(setCloudKit(owner, '_other', { A_KEY: 'x' })).rejects.toThrow('Unknown project');
    expect((await pullCloudKit(owner, '_shared')).secrets).toEqual({ GH_TOKEN: 'gh-all', CLOUDFLARE_API_TOKEN: 'cf-all' });
  });

  it('counts an inherited key as supplied without copying it into the project kit', async () => {
    const { env, owner } = await setup();
    const found = await supplyFromKits(env, 'pad-order', ['CLOUDFLARE_API_TOKEN']);
    expect(found).toEqual({ CLOUDFLARE_API_TOKEN: 'kit dùng chung của tổ chức' });
    expect(Object.keys((await pullCloudKit(owner, 'pad-order', [], Date.now(), true)).secrets).sort()).toEqual(['GH_TOKEN', 'PDA_KEY']);
  });

  it('asks the owner for a shared key nobody here can renew, on the hub project, and holds it for the owner', async () => {
    const { env } = await setup();
    const filed: Array<Record<string, unknown>> = [];
    const revoked = async () => new Response('{}', { status: 401 });
    const report = await sweepKits(env, Date.now(), { fetcher: revoked, vaultDays: {}, file: async (_env, p) => { filed.push(p as never); return { id: 77, duplicateOf: null, reason: '' }; } }, true);
    const gh = filed.find((p) => String(p.title).includes('GH_TOKEN (_shared)'));
    expect(gh).toMatchObject({ project_id: 'request-tracking', ownerHold: true });
    expect(String(gh!.title)).toContain('Cần chủ dự án cấp khoá mới');
    expect(report.alerted.map((a) => a.key)).toContain('_shared/GH_TOKEN');
  });
});
