import { describe, expect, it } from 'vitest';
import { cloudKitLog, setCloudKit } from '../src/services/cloudPass';
import { issueKitKey, kitAsShell, listKitKeys, readKitWithKey, revokeKitKey } from '../src/services/kitKeys';
import { AGENT, OWNER, PARTNER, ctxOf, testEnv } from './d1';

/** RT-0479: a shared cloud environment reads one project's kit with a revocable kit key. */
function setup() {
  const env = testEnv({ OPS_VAULT_KEY: btoa(String.fromCharCode(...new Uint8Array(32).fill(7))) } as never);
  return { env, agent: ctxOf(env, AGENT) };
}

describe('kit keys', () => {
  it('opens exactly its project kit, logs the read and stops working once revoked', async () => {
    const { env, agent } = setup();
    await setCloudKit(agent, 'pad-order', { CLOUDFLARE_API_TOKEN: "cf'tok", FLY_API_TOKEN: 'fly' });
    const { token, key } = await issueKitKey(agent, 'pad-order', 'design-env');
    expect(token).toMatch(/^kk_[a-z0-9]{8}_[0-9a-f]{64}$/);

    const kit = await readKitWithKey(env, token);
    expect(kit).toEqual({ project_id: 'pad-order', secrets: { CLOUDFLARE_API_TOKEN: "cf'tok", FLY_API_TOKEN: 'fly' } });
    await setCloudKit(agent, 'pad-order', { OPS_PAD_ORDER_CF_ACCESS_CLIENT_SECRET: 'cf-secret' }, Date.now(), true);
    expect((await readKitWithKey(env, token)).secrets).not.toHaveProperty('OPS_PAD_ORDER_CF_ACCESS_CLIENT_SECRET');
    const log = await cloudKitLog(agent, 'pad-order');
    expect(log.log[0]).toMatchObject({ action: 'cloud_read', actor: 'kitkey:design-env' });
    expect((await listKitKeys(agent, 'pad-order')).keys[0]!.last_used_at).not.toBeNull();

    // Flip the last hex digit: a fixed replacement equals the real token when it already ends in it (1 run in 16).
    const forged = `${token.slice(0, -1)}${token.endsWith('0') ? '1' : '0'}`;
    await expect(readKitWithKey(env, forged)).rejects.toMatchObject({ status: 401 });
    await expect(readKitWithKey(env, 'kk_nope')).rejects.toMatchObject({ status: 401 });
    expect(await revokeKitKey(agent, key.id)).toEqual({ revoked: true });
    await expect(readKitWithKey(env, token)).rejects.toMatchObject({ status: 401 });
  });

  it('is managed by the owner or the iMac only, and never stores the secret', async () => {
    const { env, agent } = setup();
    await expect(issueKitKey(ctxOf(env, PARTNER), 'pad-order', 'x-env')).rejects.toMatchObject({ status: 403 });
    await expect(issueKitKey(agent, 'pad-order', 'Bad Label')).rejects.toMatchObject({ status: 400 });
    const { token } = await issueKitKey(ctxOf(env, OWNER), 'pad-order', 'owner-env');
    const stored = env.DB.raw.prepare('SELECT hash FROM kit_keys').get() as { hash: string };
    expect(token).not.toContain(stored.hash);
    expect(stored.hash).toHaveLength(64);
  });

  it('renders the kit as a shell env file with safe quoting', () => {
    expect(kitAsShell('p', { B: "it's", A: 'x' })).toBe(
      "# RT cloud kit of p (RT-0479). Secret: never print, commit or paste these values.\nexport RT_KIT_PROJECT='p'\nexport A='x'\nexport B='it'\\''s'\n",
    );
  });
});
