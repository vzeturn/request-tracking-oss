import { describe, expect, it } from 'vitest';
import { pullCloudKit, sessionView, setCloudKit } from '../src/services/cloudPass';
import { sourceOf } from '../src/services/capabilityAutoSupply';
import { requestCapabilities } from '../src/services/capabilityNeeds';
import { createRequest } from '../src/services/requests';
import { act } from '../src/services/workflow';
import { AGENT, FEATURE, OWNER, ctxOf, testEnv } from './d1';

describe('hub-only Access token is never supplied to another kit (RT-0609)', () => {
  const kits = [{ project_id: 'store-pos', names: ['OPS_STORE_POS_CF_ACCESS_CLIENT_ID', 'OPS_STORE_POS_CF_ACCESS_CLIENT_SECRET', 'FLY_API_TOKEN'] }];

  it('refuses the exact and the _<PROJECT> suffix form', () => {
    expect(sourceOf(kits, 'pad-order', 'OPS_STORE_POS_CF_ACCESS_CLIENT_SECRET')).toBeNull();
    expect(sourceOf(kits, 'pad-order', 'OPS_STORE_POS_CF_ACCESS_CLIENT_SECRET_STORE_POS')).toBeNull();
    expect(sourceOf(kits, 'pad-order', 'OPS_STORE_POS_CF_ACCESS_CLIENT_ID_STORE_POS')).toBeNull();
    // Ordinary keys still copy as before.
    expect(sourceOf(kits, 'pad-order', 'FLY_API_TOKEN_STORE_POS')).toEqual(['store-pos', 'FLY_API_TOKEN']);
  });

  it('keeps both forms out of what a session reads', () => {
    expect(sessionView({ OPS_STORE_POS_CF_ACCESS_CLIENT_SECRET: 'a', OPS_STORE_POS_CF_ACCESS_CLIENT_SECRET_STORE_POS: 'b', CF_ACCESS_TEST_CLIENT_ID_X: 'c', GH_TOKEN: 'd' }))
      .toEqual({ CF_ACCESS_TEST_CLIENT_ID_X: 'c', GH_TOKEN: 'd' });
  });
});

describe('Vault credentials are never supplied to another kit (RT-0668)', () => {
  const VAULT_NAMES = ['VAULT_HUB_AI_SECRET_ID', 'VAULT_KIT_WRITER_SECRET_ID', 'VAULT_HUB_ADMIN_SECRET_ID', 'VAULT_KIT_IMPORTER_SECRET_ID'];
  const kits = [{ project_id: 'request-tracking', names: [...VAULT_NAMES, 'VAULT_HUB_ADMIN_ROLE_ID', 'GH_TOKEN'] }];

  it('sourceOf refuses every VAULT_ name, exact or with the _<PROJECT> suffix', () => {
    for (const name of [...VAULT_NAMES, 'VAULT_HUB_ADMIN_ROLE_ID']) {
      expect(sourceOf(kits, 'pad-order', name)).toBeNull();
      expect(sourceOf(kits, 'pad-order', `${name}_REQUEST_TRACKING`)).toBeNull();
    }
    expect(sourceOf(kits, 'pad-order', 'GH_TOKEN')).toEqual(['request-tracking', 'GH_TOKEN']);
  });

  it('a request_capability need for them stays open while an ordinary key is supplied', async () => {
    const env = testEnv({ OPS_VAULT_KEY: btoa(String.fromCharCode(...new Uint8Array(32).fill(9))) } as never);
    (env.DB as unknown as { raw: { exec: (sql: string) => void } }).raw.exec(
      `INSERT INTO projects (id, name, org, description, repo_path, cost_project_id, active, sort, created_at)
       VALUES ('request-tracking', 'Request Tracking', 'sr', '', '', NULL, 1, 2, '2026-11-01T00:00:00.000Z')`,
    );
    const agent = ctxOf(env, AGENT);
    await setCloudKit(agent, 'request-tracking', Object.fromEntries([...VAULT_NAMES, 'GH_TOKEN'].map((name, i) => [name, `value-${i}-secret`])));
    const made = await createRequest(agent, FEATURE, { ownerDirect: true });
    await act(agent, made.id, 'start');
    const asked = await requestCapabilities(agent, made.id, [...VAULT_NAMES, 'GH_TOKEN'].map((name) => ({ kind: 'secret', name, why: 'cần khóa' })));
    expect(asked.supplied).toEqual({ GH_TOKEN: 'request-tracking' });
    expect(asked.open.map((need) => need.name).sort()).toEqual([...VAULT_NAMES].sort());
    expect(Object.keys((await pullCloudKit(ctxOf(env, OWNER), 'pad-order')).secrets)).toEqual(['GH_TOKEN']);
  });
});
