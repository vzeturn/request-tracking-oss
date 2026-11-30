import { describe, expect, it } from 'vitest';
import { laneFor, modelsOf } from '../src/services/accountLanes';
import { candidates } from '../src/services/cloudDispatch';
import { createRequest } from '../src/services/requests';
import { accountTakes, routeWork } from '../src/services/workRouting';
import { FEATURE, OWNER, approveIfPending, ctxOf, testEnv } from './d1';

// RT-0793 (owner 2026-11-23): an account runs only the models it is enabled for; haiku is implied everywhere.
const ONE = { ROUTINE_FIRE_URL: 'https://api.test/fire-1', ROUTINE_FIRE_TOKEN: 'one', CLOUD_DISPATCH_TOKEN: 'dispatch-1' };
const THREE = { ROUTINE_FIRE_URL_3: 'https://api.test/fire-3', ROUTINE_FIRE_TOKEN_3: 'three', CLOUD_DISPATCH_TOKEN_3: 'dispatch-3' };

describe('account models', () => {
  it('default to Sonnet on a Pro plan, Sonnet + Opus otherwise, and can be set', () => {
    const env = testEnv({ ...ONE, ...THREE } as never);
    expect(modelsOf(env, 'account-3').sort()).toEqual(['haiku', 'sonnet']);
    expect(modelsOf(env, 'account-1').sort()).toEqual(['haiku', 'opus', 'sonnet']);
    expect(modelsOf({ ...env, ROUTINE_MODELS_3: 'fable' }, 'account-3').sort()).toEqual(['fable', 'haiku']);
    expect(modelsOf({ ...env, ROUTINE_MODELS: 'nonsense, Opus' }, 'account-1').sort()).toEqual(['haiku', 'opus']);
  });

  it('take only the routes whose models they are enabled for', () => {
    const hard = routeWork({ title: 'Đổi lịch', type: 'feature', triage_tier: 'hard' });
    const plain = routeWork({ title: 'Thêm bộ lọc', type: 'feature' });
    const sensitive = routeWork({ title: 'Hoàn tiền khi huỷ', type: 'feature' });
    const frontier = routeWork({ title: 'Payment webhook down', type: 'bug', severity: 'blocker', triage_tier: 'hard', frontier_ok: true });
    expect(frontier).toMatchObject({ tier: 'frontier', model: 'fable', reviewer: 'fable' });
    expect(routeWork({ ...{ title: 'Payment webhook down', type: 'bug', severity: 'blocker', triage_tier: 'hard' } }).tier).toBe('critical');
    const sonnetOnly = ['haiku', 'sonnet'];
    expect([plain, hard, sensitive, frontier].map((r) => accountTakes(sonnetOnly, r))).toEqual([true, false, false, false]);
    const fableOnly = ['haiku', 'fable'];
    expect([plain, hard, sensitive, frontier].map((r) => accountTakes(fableOnly, r))).toEqual([false, false, false, true]);
    expect([plain, hard, sensitive, frontier].map((r) => accountTakes(['sonnet', 'opus', 'fable'], r))).toEqual([true, true, true, true]);
    expect(accountTakes(null, frontier)).toBe(true);
  });

  it('leave Opus work out of the queue of a Sonnet-only account', async () => {
    const env = testEnv({ FILE_LINK_SECRET: 'test-secret', ...ONE } as never);
    await env.DB.prepare("UPDATE projects SET github = 'example-org/acme-pad-order' WHERE id = 'pad-order'").run();
    for (const title of ['Thêm bộ lọc theo ngày', 'Hoàn tiền khi khách huỷ lịch']) {
      const made = await createRequest(ctxOf(env, OWNER), { ...FEATURE, title });
      await approveIfPending(ctxOf(env, OWNER), made.id);
    }
    const now = Date.now();
    const titles = async (models: string[] | null) =>
      (await candidates(env, now, undefined, { orgs: null, projects: null, skip: [], models })).map((c) => c.title).sort();
    expect(await titles(['haiku', 'sonnet'])).toEqual(['Thêm bộ lọc theo ngày']);
    expect(await titles(['haiku', 'sonnet', 'opus'])).toHaveLength(2);
    expect(await titles(['haiku', 'fable'])).toEqual([]);
    expect(await titles(null)).toHaveLength(2);
    expect((await laneFor(env, 'account-1', now)).models?.sort()).toEqual(['haiku', 'opus', 'sonnet']);
  });
});
