import { describe, expect, it } from 'vitest';
import { setAccountConfig, withAccountConfig } from '../src/services/accountConfig';
import { modelsOf, projectsOf } from '../src/services/accountLanes';
import { OWNER, ctxOf, testEnv } from './d1';

describe('account config (RT-0793)', () => {
  it('stored fields override the environment and null clears them', async () => {
    const env = testEnv({ ROUTINE_FIRE_URL_3: 'u', ROUTINE_FIRE_TOKEN_3: 't' } as never);
    const ctx = ctxOf(env, OWNER);
    expect(modelsOf(env, 'account-3').sort()).toEqual(['haiku', 'sonnet']);
    await setAccountConfig(ctx, { account: '3', models: ['fable'], projects: 'store-pos' });
    const live = await withAccountConfig(env);
    expect(modelsOf(live, 'account-3').sort()).toEqual(['fable', 'haiku']);
    expect(projectsOf(live, 'account-3')).toEqual(['store-pos']);
    await setAccountConfig(ctx, { account: '3', models: null, projects: null });
    expect(modelsOf(await withAccountConfig(env), 'account-3').sort()).toEqual(['haiku', 'sonnet']);
    await expect(setAccountConfig(ctx, { account: '3', models: ['gpt'] })).rejects.toThrow();
  });
});
