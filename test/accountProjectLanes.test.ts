import { describe, expect, it } from 'vitest';
import type { Env } from '../src/env';
import { ACCOUNT_COOLDOWN_MS, accountOfToken, fireTargets, laneFor, PLAN_CAPACITY } from '../src/services/accountLanes';
import { dispatchBatch } from '../src/services/batches';
import { candidates, dispatchNext, fireStandby } from '../src/services/cloudDispatch';
import { wakeOne } from '../src/services/dispatchCoordinator';
import { createRequest } from '../src/services/requests';
import { act } from '../src/services/workflow';
import { FEATURE, OWNER, ctxOf, testEnv , approveIfPending } from './d1';

// RT-0659 (owner 2026-11-22): account 3 works only StorePos and account 4 only Request Tracking. A dedicated account
// never takes another project; the other accounts leave its projects to it while it is ready and take them back when
// it is paused, so nothing stalls behind it.

const NOW = Date.now();
const iso = (ms: number) => new Date(ms).toISOString();
const none = () => undefined;

const ONE = { ROUTINE_FIRE_URL: 'https://api.test/fire-1', ROUTINE_FIRE_TOKEN: 'one', CLOUD_DISPATCH_TOKEN: 'dispatch-1' };
const TWO = { ROUTINE_FIRE_URL_2: 'https://api.test/fire-2', ROUTINE_FIRE_TOKEN_2: 'two', CLOUD_DISPATCH_TOKEN_2: 'dispatch-2' };
const THREE = { ROUTINE_FIRE_URL_3: 'https://api.test/fire-3', ROUTINE_FIRE_TOKEN_3: 'three', CLOUD_DISPATCH_TOKEN_3: 'dispatch-3', ROUTINE_PROJECTS_3: 'store-pos' };
const FOUR = { ROUTINE_FIRE_URL_4: 'https://api.test/fire-4', ROUTINE_FIRE_TOKEN_4: 'four', CLOUD_DISPATCH_TOKEN_4: 'dispatch-4', ROUTINE_PLAN_4: 'pro', ROUTINE_PROJECTS_4: 'request-tracking' };

async function setup(over: Partial<Env> = { ...ONE, ...TWO, ...THREE, ...FOUR }): Promise<Env> {
  const env = testEnv({ FILE_LINK_SECRET: 'test-secret', ...over } as never);
  await env.DB.prepare("INSERT INTO settings (key, value, updated_at) VALUES ('dispatch_tuning', '{\"min_queue_to_wake\":1,\"imac_only_projects\":[]}', '2026-01-01T00:00:00Z')").run(); // RT-1044: one request wakes; ADR 0169 off so request-tracking stays a cloud lane here
  await env.DB.prepare("UPDATE projects SET github = 'example-org/acme-pad-order' WHERE id = 'pad-order'").run();
  await env.DB.prepare("UPDATE projects SET github = 'example-org/site-backup' WHERE id = 'site-backup'").run();
  const at = iso(NOW);
  for (const [id, name, github] of [['store-pos', 'StorePos', 'example-org/store-pos'], ['request-tracking', 'Request Tracking', 'example-org/request-tracking']]) {
    await env.DB.prepare(`INSERT OR IGNORE INTO projects (id, name, org, description, repo_path, cost_project_id, active, sort, created_at)
      VALUES (?, ?, 'sr', '', '', NULL, 1, 100, ?)`).bind(id, name, at).run();
    await env.DB.prepare('UPDATE projects SET github = ? WHERE id = ?').bind(github, id).run();
  }
  return env;
}
async function approved(env: Env, project: string, count: number): Promise<number[]> {
  const ids: number[] = [];
  for (let i = 0; i < count; i++) {
    const made = await createRequest(ctxOf(env, OWNER), { ...FEATURE, project_id: project, title: `Việc ${project} số ${i}` });
    await approveIfPending(ctxOf(env, OWNER), made.id);
    ids.push(made.id);
  }
  return ids;
}
const cool = (env: Env, account: string) => env.DB.prepare('INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)')
  .bind(`standby_cooldown_${account}`, iso(NOW + ACCOUNT_COOLDOWN_MS), iso(NOW)).run();
function recorder() {
  const urls: string[] = [];
  const fetcher = (async (url: string) => { urls.push(url); return new Response('{}'); }) as unknown as typeof fetch;
  return { urls, fetcher, count: (n: number) => urls.filter((u) => u.endsWith(`fire-${n}`)).length };
}
const projectsOf = async (env: Env, account: 'account-1' | 'account-2' | 'account-3' | 'account-4') =>
  [...new Set((await candidates(env, NOW, undefined, await laneFor(env, account, NOW))).map((c) => c.project_id))].sort();

describe('dedicated accounts 3 and 4', () => {
  it('know their token, Pro plan and projects', async () => {
    const env = await setup();
    expect(accountOfToken(env, 'dispatch-4')).toBe('account-4');
    expect(fireTargets(env).find((t) => t.name === 'account-4')).toMatchObject({ plan: 'pro', ...PLAN_CAPACITY.pro });
    expect((await laneFor(env, 'account-3', NOW)).projects).toEqual(['store-pos']);
    expect((await laneFor(env, 'account-4', NOW)).projects).toEqual(['request-tracking']);
    expect((await laneFor({ ...env, ROUTINE_PROJECTS_4: 'request-tracking, Dev-Library' }, 'account-4', NOW)).projects)
      .toEqual(['request-tracking', 'dev-library']);
  });

  it('account 4 defaults to Max and helps every project, none dedicated (2026-11-22)', async () => {
    const env = await setup({ ...ONE, ...TWO, ...THREE, ROUTINE_FIRE_URL_4: 'https://api.test/fire-4', ROUTINE_FIRE_TOKEN_4: 'four', CLOUD_DISPATCH_TOKEN_4: 'dispatch-4' });
    expect(fireTargets(env).find((t) => t.name === 'account-4')).toMatchObject({ plan: 'max', ...PLAN_CAPACITY.max });
    expect((await laneFor(env, 'account-4', NOW)).projects).toBeNull();
  });

  it('are handed only their own projects, never another one, even when asked for it', async () => {
    const env = await setup();
    await approved(env, 'pad-order', 1);
    await approved(env, 'site-backup', 1);
    await approved(env, 'store-pos', 1);
    await approved(env, 'request-tracking', 1);
    expect(await projectsOf(env, 'account-3')).toEqual(['store-pos']);
    expect(await projectsOf(env, 'account-4')).toEqual(['request-tracking']);
    const lane3 = await laneFor(env, 'account-3', NOW);
    expect((await dispatchNext(env, none, NOW, 'site-backup', lane3)).state).toBe('idle');
    expect((await dispatchBatch(env, none, NOW, 'pad-order', 4, lane3, 'account-3')).state).toBe('idle');
    // Accounts 3 and 4 both cooling: still nothing outside their projects.
    await cool(env, 'account-1');
    await cool(env, 'account-2');
    expect(await projectsOf(env, 'account-3')).toEqual(['store-pos']);
  });

  it('leave accounts 1 and 2 their own lanes, without the dedicated projects while those accounts are ready', async () => {
    const env = await setup();
    await approved(env, 'pad-order', 1);
    await approved(env, 'site-backup', 1);
    await approved(env, 'store-pos', 1);
    await approved(env, 'request-tracking', 1);
    expect(await projectsOf(env, 'account-1')).toEqual(['pad-order']);
    expect(await projectsOf(env, 'account-2')).toEqual(['site-backup']);
    // Account 4 paused: account 2 takes Request Tracking back; StorePos stays with account 3.
    await cool(env, 'account-4');
    expect(await projectsOf(env, 'account-2')).toEqual(['request-tracking', 'site-backup']);
  });

  it('are woken only for work of their projects in the standby round', async () => {
    const env = await setup();
    await approved(env, 'pad-order', 1);
    await approved(env, 'site-backup', 1);
    const first = recorder();
    expect(await fireStandby(env, NOW, first.fetcher)).toBe('fired');
    expect([first.count(1), first.count(2), first.count(3), first.count(4)]).toEqual([1, 1, 0, 0]);

    const other = await setup();
    await approved(other, 'store-pos', 2);
    await approved(other, 'request-tracking', 1);
    const second = recorder();
    expect(await fireStandby(other, NOW, second.fetcher)).toBe('fired');
    // One Pro fire each; accounts 1 and 2 leave those projects to them.
    expect([second.count(1), second.count(2), second.count(3), second.count(4)]).toEqual([0, 0, 1, 1]);
  });

  it('are woken by an event only for their projects', async () => {
    const env = await setup();
    await approved(env, 'request-tracking', 1);
    const rt = recorder();
    expect(await wakeOne(env, NOW, 'sr', [], rt.fetcher, 'request-tracking')).toBe('fired');
    expect(rt.urls).toEqual(['https://api.test/fire-4']);
    await cool(env, 'account-1');
    await cool(env, 'account-2');
    const backup = recorder();
    expect(await wakeOne(env, NOW, 'sr', [], backup.fetcher, 'site-backup')).toBe('idle');
    expect(backup.urls).toEqual([]);
  });

  it('hand their projects back to account 2 when paused', async () => {
    const env = await setup();
    await approved(env, 'store-pos', 1);
    await cool(env, 'account-3');
    const { fetcher, count } = recorder();
    expect(await fireStandby(env, NOW, fetcher)).toBe('fired');
    expect([count(2), count(3)]).toEqual([1, 0]);
  });
});
