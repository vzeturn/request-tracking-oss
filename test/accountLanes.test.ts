import { describe, expect, it } from 'vitest';
import type { Env } from '../src/env';
import {
  ACCOUNT_COOLDOWN_MS, accountOfToken, coolDown, fireTargets, isOverflow, laneOf, laneOrgs, PLAN_CAPACITY, capacityOf, readyTargets,
} from '../src/services/accountLanes';
import { dispatchBatch } from '../src/services/batches';
import { fireStandby, liveSessions } from '../src/services/cloudDispatch';
import { wakeOne } from '../src/services/dispatchCoordinator';
import { createRequest } from '../src/services/requests';
import { act } from '../src/services/workflow';
import { FEATURE, OWNER, ctxOf, testEnv , approveIfPending } from './d1';

// RT-0659 (ADR 0102): a third Claude account, Pro by default. Account 3 is dedicated to StorePos by default
// (accountProjectLanes.test.ts); here ROUTINE_PROJECTS_3 is emptied so it has no lane at all and is overflow: it takes
// work of any organisation when it has room, after the accounts with more quota left, and never changes which lane
// accounts 1 and 2 serve.

const NOW = Date.now();
const H = 3600_000;
const iso = (ms: number) => new Date(ms).toISOString();
const none = () => undefined;

const ONE = { ROUTINE_FIRE_URL: 'https://api.test/fire-1', ROUTINE_FIRE_TOKEN: 'one', CLOUD_DISPATCH_TOKEN: 'dispatch-1' };
const TWO = { ROUTINE_FIRE_URL_2: 'https://api.test/fire-2', ROUTINE_FIRE_TOKEN_2: 'two', CLOUD_DISPATCH_TOKEN_2: 'dispatch-2' };
const THREE = {
  ROUTINE_FIRE_URL_3: 'https://api.test/fire-3', ROUTINE_FIRE_TOKEN_3: 'three', CLOUD_DISPATCH_TOKEN_3: 'dispatch-3', ROUTINE_PROJECTS_3: '',
};

type Raw = { exec: (sql: string) => void };
const raw = (env: Env): Raw => (env.DB as unknown as { raw: Raw }).raw;

async function setup(over: Partial<Env> = { ...ONE, ...TWO, ...THREE }): Promise<Env> {
  const env = testEnv({ FILE_LINK_SECRET: 'test-secret', ...over } as never);
  await env.DB.prepare("INSERT INTO settings (key, value, updated_at) VALUES ('dispatch_tuning', '{\"min_queue_to_wake\":1}', '2026-01-01T00:00:00Z')").run(); // RT-1044: one request wakes
  await env.DB.prepare("UPDATE projects SET github = 'example-org/acme-pad-order' WHERE id = 'pad-order'").run();
  await env.DB.prepare("UPDATE projects SET github = 'example-org/site-backup' WHERE id = 'site-backup'").run();
  return env;
}
async function approved(env: Env, project: string, count: number): Promise<void> {
  for (let i = 0; i < count; i++) {
    const made = await createRequest(ctxOf(env, OWNER), { ...FEATURE, project_id: project, title: `Việc ${project} số ${i}` });
    await approveIfPending(ctxOf(env, OWNER), made.id);
  }
}
const cool = (env: Env, account: string) => env.DB.prepare('INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)')
  .bind(`standby_cooldown_${account}`, iso(NOW + ACCOUNT_COOLDOWN_MS), iso(NOW)).run();
const reading = (env: Env, account: string, week: number) => raw(env).exec(
  `INSERT INTO claude_accounts (account, five_hour_pct, five_hour_resets_at, seven_day_pct, seven_day_resets_at, reading_at, machine, updated_at)
   VALUES ('${account}', 10, '${iso(NOW + 2 * H)}', ${week}, '${iso(NOW + 48 * H)}', '${iso(NOW - 60_000)}', 'hub', '${iso(NOW)}')`);
function recorder() {
  const urls: string[] = [];
  const fetcher = (async (url: string) => { urls.push(url); return new Response('{}'); }) as unknown as typeof fetch;
  return { urls, fetcher, count: (n: number) => urls.filter((u) => u.endsWith(`fire-${n}`)).length };
}

describe('account 3 configuration (overflow)', () => {
  it('maps CLOUD_DISPATCH_TOKEN_3 to account-3 and nothing else to it', async () => {
    const env = await setup();
    expect(accountOfToken(env, 'dispatch-3')).toBe('account-3');
    expect(accountOfToken(env, 'dispatch-2')).toBe('account-2');
    expect(accountOfToken(env, 'dispatch-1')).toBe('account-1');
    expect(accountOfToken(env, 'dispatch-')).toBeNull();
    expect(accountOfToken(env, '')).toBeNull();
    // Without account 1's token the door stays closed, as before.
    expect(accountOfToken({ ...env, CLOUD_DISPATCH_TOKEN: undefined }, 'dispatch-3')).toBeNull();
  });

  it('is a fire target only with both URL_3 and TOKEN_3, on the Pro plan unless ROUTINE_PLAN_3 says otherwise', async () => {
    const env = await setup();
    const three = fireTargets(env).find((t) => t.name === 'account-3');
    expect(three).toMatchObject({ plan: 'pro', ...PLAN_CAPACITY.pro });
    expect(three).toMatchObject({ sessions: 2, fires: 1 });
    expect(fireTargets(env).map((t) => t.plan)).toEqual(['max', 'max', 'pro']);
    expect(fireTargets({ ...env, ROUTINE_PLAN_3: 'Max' }).find((t) => t.name === 'account-3')?.plan).toBe('max');
    expect(fireTargets({ ...env, ROUTINE_FIRE_TOKEN_3: undefined }).map((t) => t.name)).toEqual(['account-1', 'account-2']);
    expect(fireTargets({ ...env, ROUTINE_FIRE_URL_3: undefined }).map((t) => t.name)).toEqual(['account-1', 'account-2']);
  });

  it('has no lane unless ROUTINE_ORGS_3 is set, and leaves the lanes of accounts 1 and 2 as they were', async () => {
    const env = await setup();
    expect(laneOf(env, 'account-3')).toEqual([]);
    expect(isOverflow(env, 'account-3')).toBe(true);
    expect(await laneOrgs(env, 'account-3', NOW)).toBeNull();
    expect(await laneOrgs(env, 'account-1', NOW)).toEqual(['acme']);
    expect(await laneOrgs(env, 'account-2', NOW)).toEqual(['sr']);
    expect(laneOf({ ...env, ROUTINE_ORGS_3: 'SR, acme' }, 'account-3')).toEqual(['sr', 'acme']);
    expect(await laneOrgs({ ...env, ROUTINE_ORGS_3: 'sr' }, 'account-3', NOW)).toEqual(['sr']);
  });

  it('does not count as the account taking a paused lane: account 2 alone takes Acme too', async () => {
    const env = await setup();
    await cool(env, 'account-1');
    expect(await laneOrgs(env, 'account-2', NOW)).toBeNull();
    // Account 3 only: it works everything (nothing to share a lane with).
    expect(await laneOrgs(await setup({ ...ONE, ...THREE, ROUTINE_FIRE_URL: undefined } as never), 'account-3', NOW)).toBeNull();
  });

  it('is ordered by quota left like the others: after an account with more left, before one with less', async () => {
    const env = await setup();
    reading(env, '1', 20);
    reading(env, '2', 50);
    reading(env, '3', 80);
    expect((await readyTargets(env, NOW)).map((t) => t.name)).toEqual(['account-1', 'account-2', 'account-3']);
    const other = await setup();
    reading(other, '1', 60);
    reading(other, '3', 10);
    expect((await readyTargets(other, NOW)).map((t) => t.name)).toEqual(['account-3', 'account-1', 'account-2']);
  });
});

describe('overflow account 3 in the standby round', () => {
  it('takes nothing while the lane account with more quota still has room for the work', async () => {
    const env = await setup();
    await approved(env, 'pad-order', 2);
    const { fetcher, count } = recorder();
    expect(await fireStandby(env, NOW, fetcher)).toBe('fired');
    expect(count(1)).toBe(2);
    expect(count(3)).toBe(0);
  });

  it('takes the work of any organisation, one fire per round, when accounts 1 and 2 are cooling', async () => {
    const env = await setup();
    await approved(env, 'pad-order', 3);
    await approved(env, 'site-backup', 1);
    await cool(env, 'account-1');
    await cool(env, 'account-2');
    const { fetcher, count, urls } = recorder();
    expect(await fireStandby(env, NOW, fetcher)).toBe('fired');
    expect(urls).toEqual(['https://api.test/fire-3']);
    expect(count(3)).toBe(PLAN_CAPACITY.pro.fires);
  });

  it('takes what a full lane account leaves, minus the wakes that account just made', async () => {
    // Account 1 on Pro: 1 fire for 3 Acme requests. Account 3 (raised to Max here so its fire cap does not hide the
    // count) takes the two left, not all three again.
    const env = await setup({ ...ONE, ...TWO, ...THREE, ROUTINE_PLAN: 'pro', ROUTINE_PLAN_3: 'max' } as never);
    await approved(env, 'pad-order', 3);
    const { fetcher, count } = recorder();
    expect(await fireStandby(env, NOW, fetcher)).toBe('fired');
    expect(count(1)).toBe(1);
    expect(count(2)).toBe(0);
    expect(count(3)).toBe(2);
    // On its default Pro plan it takes one of them (1 fire per round).
    const pro = await setup({ ...ONE, ...TWO, ...THREE, ROUTINE_PLAN: 'pro' } as never);
    await approved(pro, 'pad-order', 3);
    const second = recorder();
    expect(await fireStandby(pro, NOW, second.fetcher)).toBe('fired');
    expect([second.count(1), second.count(3)]).toEqual([1, 1]);
  });

  it('holds its 2-session cap against its own sessions, in the cron round and on an event wake', async () => {
    const env = await setup();
    await approved(env, 'pad-order', 3);
    await approved(env, 'site-backup', 1);
    await dispatchBatch(env, none, NOW, 'pad-order', 1, null, 'account-3');
    await dispatchBatch(env, none, NOW, 'site-backup', 1, null, 'account-3');
    expect(await liveSessions(env, NOW, null, 'account-3')).toBe(2);
    expect(await liveSessions(env, NOW, null, 'account-1')).toBe(0);
    await cool(env, 'account-1');
    await cool(env, 'account-2');
    const { fetcher, urls } = recorder();
    expect(await fireStandby(env, NOW, fetcher)).toBe('idle');
    expect(await wakeOne(env, NOW, 'acme', [], fetcher)).toBe('idle');
    expect(urls).toEqual([]);
  });

  it('is woken by an event when the lane account is cooling and it has room', async () => {
    const env = await setup();
    await approved(env, 'pad-order', 1);
    await cool(env, 'account-1');
    await cool(env, 'account-2');
    const { fetcher, urls } = recorder();
    expect(await wakeOne(env, NOW, 'acme', [], fetcher)).toBe('fired');
    expect(urls).toEqual(['https://api.test/fire-3']);
  });

  it('changes nothing for accounts 1 and 2 when account 3 is not configured', async () => {
    const env = await setup({ ...ONE, ...TWO } as never);
    await approved(env, 'pad-order', 2);
    await approved(env, 'site-backup', 1);
    const { fetcher, count, urls } = recorder();
    expect(await fireStandby(env, NOW, fetcher)).toBe('fired');
    expect([count(1), count(2), urls.length]).toEqual([2, 1, 3]);
  });
});

describe('refusal while the week is spent (RT-0678)', () => {
  it('rests the account until its real weekly reset, not an hour', async () => {
    const env = await setup();
    reading(env, '1', 98); // weekly resets NOW + 48 h
    const [target] = fireTargets(env);
    await coolDown(env, target, null, NOW);
    const row = await env.DB.prepare("SELECT value FROM settings WHERE key = 'standby_cooldown_account-1'").first<{ value: string }>();
    expect(row?.value).toBe(iso(NOW + 48 * H));
  });

  it('keeps the short cooldown while the week still has room', async () => {
    const env = await setup();
    reading(env, '1', 40);
    const [target] = fireTargets(env);
    await coolDown(env, target, null, NOW);
    const row = await env.DB.prepare("SELECT value FROM settings WHERE key = 'standby_cooldown_account-1'").first<{ value: string }>();
    expect(row?.value).toBe(iso(NOW + ACCOUNT_COOLDOWN_MS));
  });
});

describe('reserve, drain and deferral (RT-0678)', () => {
  it('a reserve account takes only urgent work; drain takes no new work', async () => {
    const env = await setup();
    const { setAccountMode } = await import('../src/services/accountModes');
    await setAccountMode(ctxOf(env, OWNER), { account: '1', mode: 'reserve', reason: 'để dành cho việc khẩn' }, NOW);
    expect((await readyTargets(env, NOW)).map((t) => t.name)).not.toContain('account-1');
    const urgent = await createRequest(ctxOf(env, OWNER), { ...FEATURE, priority: 'urgent', title: 'Việc khẩn' });
    await approveIfPending(ctxOf(env, OWNER), urgent.id);
    expect((await readyTargets(env, NOW)).map((t) => t.name)).toContain('account-1');
    await setAccountMode(ctxOf(env, OWNER), { account: '1', mode: 'drain', reason: 'xả hết việc đang chạy' }, NOW);
    expect((await readyTargets(env, NOW)).map((t) => t.name)).not.toContain('account-1');
  });

  it('defers non-urgent work when every account is near its threshold, but not urgent work', async () => {
    const env = await setup();
    for (const t of fireTargets(env)) reading(env, t.name.slice('account-'.length), 88);
    // RT-1304: deferral is off by default (the only gates are 5-hour 90 % and weekly 98 %); account_stop_pct turns it on.
    expect((await readyTargets(env, NOW)).length).toBeGreaterThan(0);
    raw(env).exec(`INSERT INTO settings (key, value, updated_at) VALUES ('account_stop_pct', '{"defer_pct": 85}', '2026-11-21T00:00:00.000Z')`);
    expect(await readyTargets(env, NOW)).toEqual([]);
    const urgent = await createRequest(ctxOf(env, OWNER), { ...FEATURE, priority: 'urgent', title: 'Việc khẩn' });
    await approveIfPending(ctxOf(env, OWNER), urgent.id);
    expect((await readyTargets(env, NOW)).length).toBeGreaterThan(0);
  });
});

describe('toolchain routines per account (RT-0667)', () => {
  const GO_2 = { ROUTINE_FIRE_URL_GO_2: 'https://api.test/go-2', ROUTINE_FIRE_TOKEN_GO_2: 'g2' };
  const DOTNET_1 = { ROUTINE_FIRE_URL_DOTNET: 'https://api.test/dotnet-1', ROUTINE_FIRE_TOKEN_DOTNET: 'd1' };
  async function toolchained(over: Partial<Env>): Promise<Env> {
    const env = await setup(over);
    raw(env).exec("UPDATE projects SET toolchain = 'dotnet' WHERE id = 'pad-order'");
    raw(env).exec("UPDATE projects SET toolchain = 'go' WHERE id = 'site-backup'");
    return env;
  }

  it('wakes each account\'s own toolchain routine, named by its suffix', async () => {
    const env = await toolchained({ ...ONE, ...TWO, ...GO_2, ...DOTNET_1 } as never);
    await approved(env, 'pad-order', 2);
    await approved(env, 'site-backup', 1);
    const { fetcher, urls } = recorder();
    expect(await fireStandby(env, NOW, fetcher)).toBe('fired');
    expect([...urls].sort()).toEqual(['https://api.test/dotnet-1', 'https://api.test/dotnet-1', 'https://api.test/go-2']);
  });

  it('falls back to the general routine of the account that takes the work when it has no routine for the toolchain', async () => {
    const env = await toolchained({ ...ONE, ...TWO, ...GO_2, ...DOTNET_1 } as never);
    await approved(env, 'pad-order', 1);
    await approved(env, 'site-backup', 1);
    await cool(env, 'account-1');
    // Account 2 alone takes Acme too: it has a go routine but no ROUTINE_FIRE_URL_DOTNET_2 (account 1's does not count).
    const { fetcher, urls } = recorder();
    expect(await fireStandby(env, NOW, fetcher)).toBe('fired');
    expect([...urls].sort()).toEqual(['https://api.test/fire-2', 'https://api.test/go-2']);
  });

  it('keeps the plan caps per account: a toolchain routine spends its account\'s wakes', async () => {
    const env = await toolchained({ ...ONE, ...TWO, ...THREE, ROUTINE_FIRE_URL_DOTNET_3: 'https://api.test/dotnet-3', ROUTINE_FIRE_TOKEN_DOTNET_3: 'd3' } as never);
    await approved(env, 'pad-order', 3);
    await cool(env, 'account-1');
    await cool(env, 'account-2');
    const { fetcher, urls } = recorder();
    expect(await fireStandby(env, NOW, fetcher)).toBe('fired');
    expect(urls).toEqual(['https://api.test/dotnet-3']);
    expect(urls.length).toBe(PLAN_CAPACITY.pro.fires);
  });

  it('cools the whole account when its toolchain routine answers 429', async () => {
    const env = await toolchained({ ...ONE, ...TWO, ...DOTNET_1 } as never);
    await approved(env, 'pad-order', 1);
    const urls: string[] = [];
    const fetcher = (async (url: string) => {
      urls.push(url);
      return new Response('limit', { status: url.endsWith('dotnet-1') ? 429 : 200 });
    }) as unknown as typeof fetch;
    expect(await fireStandby(env, NOW, fetcher)).toBe('fired');
    // Account 1 cools as a whole; account 2, alone now, takes the Acme request with its general routine.
    expect(urls).toEqual(['https://api.test/dotnet-1', 'https://api.test/fire-2']);
    expect((await readyTargets(env, NOW)).map((t) => t.name)).not.toContain('account-1');
  });

  it('wakes the toolchain routine of the event\'s project on an event wake, the general one without a project', async () => {
    const env = await toolchained({ ...ONE, ...TWO, ...GO_2, ...DOTNET_1 } as never);
    await approved(env, 'pad-order', 1);
    await approved(env, 'site-backup', 1);
    const { fetcher, urls } = recorder();
    expect(await wakeOne(env, NOW, 'sr', [], fetcher, 'site-backup')).toBe('fired');
    expect(await wakeOne(env, NOW, 'acme', [], fetcher, 'pad-order')).toBe('fired');
    expect(await wakeOne(env, NOW, 'acme', [], fetcher)).toBe('fired');
    expect(urls).toEqual(['https://api.test/go-2', 'https://api.test/dotnet-1', 'https://api.test/fire-1']);
  });
});

describe('per-account capacity (RT-0898)', () => {
  it('uses the account cap until cap_until, then the plan share', () => {
    const env = testEnv({ ROUTINE_SESSIONS_3: '12', ROUTINE_FIRES_3: '6', ROUTINE_CAP_UNTIL_3: '2026-11-29T17:00:00.000Z' } as never);
    expect(capacityOf(env, '3', 'pro', Date.parse('2026-11-29T16:59:00Z'))).toEqual({ sessions: 12, fires: 6 });
    expect(capacityOf(env, '3', 'pro', Date.parse('2026-11-29T17:00:00Z'))).toEqual(PLAN_CAPACITY.pro);
    expect(capacityOf(env, '2', 'max')).toEqual(PLAN_CAPACITY.max);
    expect(capacityOf({ ...env, ROUTINE_CAP_UNTIL_3: undefined } as never, '3', 'pro', Date.parse('2999-01-01T00:00:00Z'))).toEqual({ sessions: 12, fires: 6 });
  });

  it('reads the plan share from the dispatch tuning laid on the env', () => {
    const env = testEnv({ ROUTINE_FIRE_URL_3: 'https://api.test/f3', ROUTINE_FIRE_TOKEN_3: 't3', DISPATCH_TUNING: JSON.stringify({ plan_capacity: { pro: { sessions: 4 } } }) } as never);
    expect(fireTargets(env).find((t) => t.name === 'account-3')).toMatchObject({ plan: 'pro', sessions: 4, fires: PLAN_CAPACITY.pro.fires });
  });
});
