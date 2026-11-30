import { describe, expect, it } from 'vitest';
import type { Env } from '../src/env';
import { assessTargets, readyTargets, takesUrgent } from '../src/services/accountLanes';
import { DEFAULT_POLICY, orderBy, policyOf, POLICIES } from '../src/services/dispatchPolicy';
import { lacksModels, NO_READING_BASE, rankScores, scoreAccounts, type ScoreInput } from '../src/services/dispatchScoring';
import { DEFAULT_TUNING } from '../src/services/dispatchTuning';
import { createRequest } from '../src/services/requests';
import { burnFrom } from '../src/services/usageEstimate';
import { FEATURE, OWNER, ctxOf, testEnv } from './d1';

/** RT-1044 (ADR 0125): the account score of the `scored` dispatch policy. */

const NOW = Date.parse('2026-11-24T16:00:00Z');
const H = 3600_000;
const MIN = 60_000;
const iso = (ms: number) => new Date(ms).toISOString();
const TUNING = { reset_soon_minutes: 45, week_reset_soon_hours: 6, reserve_pct: 10 };

/** An account at `five` / `week` percent, resetting in 3 hours / 2 days unless said otherwise; Opus + Sonnet. */
const input = (account: string, over: Partial<ScoreInput> = {}): ScoreInput => ({
  account, five_hour_pct: 20, five_hour_resets_at: iso(NOW + 3 * H), seven_day_pct: 20, seven_day_resets_at: iso(NOW + 48 * H),
  burn_five_per_hour: 0, burn_week_per_hour: 0, models: ['sonnet', 'opus', 'haiku'], ...over,
});
const score = (inputs: ScoreInput[], options = {}, tuning = TUNING) => scoreAccounts(inputs, tuning, NOW, options);
const byName = (scores: ReturnType<typeof score>) => Object.fromEntries(scores.map((s) => [s.account, s]));
const order = (scores: ReturnType<typeof score>) => rankScores(scores).map((s) => s.account);

describe('scoreAccounts: headroom and window resets', () => {
  it('more headroom scores higher when nothing resets soon', () => {
    const scores = score([input('a', { five_hour_pct: 60 }), input('b', { five_hour_pct: 20 }), input('c', { seven_day_pct: 70 })]);
    expect(order(scores)).toEqual(['b', 'a', 'c']);
    expect(byName(scores).b.score).toBe(80);
    expect(byName(scores).b.parts).toMatchObject({ reading: 'ok', boost: 0, reset_soon: false });
  });

  it('a 5-hour window about to reset with quota left moves that account ahead (heavy work goes there first)', () => {
    const soon = input('soon', { five_hour_pct: 50, five_hour_resets_at: iso(NOW + 20 * MIN) });
    const later = input('later', { five_hour_pct: 30, five_hour_resets_at: iso(NOW + 3 * H) });
    // Without the reset the account with more headroom leads; 20 minutes before its reset the other one does.
    expect(order(score([soon, later], {}, { ...TUNING, reset_soon_minutes: 5 }))).toEqual(['later', 'soon']);
    const scores = score([soon, later]);
    expect(order(scores)).toEqual(['soon', 'later']);
    expect(byName(scores).soon.parts).toMatchObject({ reset_soon: true, minutes_to_five_reset: 20 });
    expect(byName(scores).soon.score).toBeGreaterThan(byName(scores).later.score);
  });

  it('the closer the reset, the bigger the boost; a reset outside reset_soon_minutes gives none', () => {
    const at = (minutes: number) => score([input('x', { five_hour_pct: 50, five_hour_resets_at: iso(NOW + minutes * MIN) })])[0].score;
    expect(at(10)).toBeGreaterThan(at(30));
    expect(at(30)).toBeGreaterThan(at(44));
    expect(at(44)).toBeGreaterThan(at(46));
    expect(at(46)).toBe(at(120));
  });

  it('a weekly window resetting within 6 hours counts too, and week_reset_soon_hours moves that line', () => {
    const soon = input('soon', { seven_day_pct: 60, seven_day_resets_at: iso(NOW + 4 * H) });
    const other = input('other', { seven_day_pct: 40 });
    expect(order(score([soon, other]))).toEqual(['soon', 'other']);
    expect(order(score([soon, other], {}, { ...TUNING, week_reset_soon_hours: 1 }))).toEqual(['other', 'soon']);
  });

  it('boosts only quota beyond the reserve: an account at its reserve has nothing left to spend', () => {
    const scores = score([input('full', { five_hour_pct: 90, five_hour_resets_at: iso(NOW + 10 * MIN) })], { urgent: true });
    expect(scores[0].parts).toMatchObject({ boost: 0, reset_soon: false });
  });

  it('a window that has already reset counts as empty', () => {
    const [fresh] = score([input('x', { five_hour_pct: 99, five_hour_resets_at: iso(NOW - MIN), seven_day_pct: 0 })]);
    expect(fresh.score).toBe(100);
    expect(fresh.excluded).toBeUndefined();
  });

  it('an account that spent its hourly wakes stays ready but ranks last', () => {
    const scores = score([input('spent', { five_hour_pct: 0, seven_day_pct: 0, hour_full: true }), input('other', { five_hour_pct: 80 })]);
    expect(order(scores)).toEqual(['other', 'spent']);
    expect(byName(scores).spent.excluded).toBeUndefined();
  });
});

describe('scoreAccounts: burn forecast and the incident reserve', () => {
  it('projects usage to the reset: pct + burn x hours to reset, and the score follows the projection', () => {
    const burning = input('burning', { five_hour_pct: 40, burn_five_per_hour: 10 }); // 3 h to reset: 40 + 30
    const quiet = input('quiet', { five_hour_pct: 40, burn_five_per_hour: 0 });
    const scores = score([burning, quiet]);
    expect(byName(scores).burning.parts).toMatchObject({ projected_five: 70, headroom_five: 60, base: 30 });
    expect(byName(scores).quiet.parts).toMatchObject({ projected_five: 40, base: 60 });
    expect(order(scores)).toEqual(['quiet', 'burning']);
  });

  it('without burn data the burn counts as 0 and parts says so', () => {
    const [unknown] = score([input('x', { five_hour_pct: 40, burn_five_per_hour: null, burn_week_per_hour: null })]);
    expect(unknown.parts.burn).toBe('unavailable, assumed 0');
    expect(unknown.parts.projected_five).toBe(40);
    expect(score([input('y')])[0].parts.burn).toBe('measured');
  });

  it('keeps a reserve of reserve_pct for urgent work: a projection that reaches it is out for ordinary work only', () => {
    const near = input('near', { five_hour_pct: 60, burn_five_per_hour: 10 }); // 60 + 30 = 90 = 100 - reserve
    const fine = input('fine', { five_hour_pct: 60, burn_five_per_hour: 9 }); // 87
    const ordinary = score([near, fine]);
    expect(byName(ordinary).near.excluded).toBe('reserve');
    expect(byName(ordinary).fine.excluded).toBeUndefined();
    expect(order(ordinary)).toEqual(['fine']);
    const urgent = score([near, fine], { urgent: true });
    expect(byName(urgent).near.excluded).toBeUndefined();
    expect(order(urgent)).toEqual(['fine', 'near']);
  });

  it('the reserve follows reserve_pct: 0 keeps nothing back, 30 keeps more', () => {
    const account = input('a', { five_hour_pct: 80 });
    expect(score([account], {}, { ...TUNING, reserve_pct: 0 })[0].excluded).toBeUndefined();
    expect(score([account], {}, { ...TUNING, reserve_pct: 10 })[0].excluded).toBeUndefined();
    expect(score([account], {}, { ...TUNING, reserve_pct: 30 })[0].excluded).toBe('reserve');
    expect(score([input('b', { seven_day_pct: 95 })], {}, { ...TUNING, reserve_pct: 0 })[0].excluded).toBeUndefined();
  });

  it('the weekly window is projected over its own, longer horizon', () => {
    const [week] = score([input('w', { seven_day_pct: 50, burn_week_per_hour: 1 })]); // 48 h to reset: 50 + 48 = 98
    expect(week.parts.projected_week).toBe(98);
    expect(week.excluded).toBe('reserve');
  });

  it('burnFrom turns the last hours of cloud usage into points per hour of each window', () => {
    const caps = { five: 100, week: 1000 };
    expect(burnFrom([], caps, NOW)).toBeNull();
    // 80 USD over the last 8 hours: 50 USD in the last 5 hours = 10 USD/h = 10 %/h of a 100 USD window;
    // 80 USD in the last 24 hours = 3.3 USD/h = 0.3 %/h of a 1000 USD week.
    expect(burnFrom([{ start: NOW - 8 * H, usd: 80 }], caps, NOW)).toEqual({ five_per_hour: 10, week_per_hour: 0.3 });
  });
});

describe('scoreAccounts: model lanes and missing readings', () => {
  it('never puts Opus work on a Sonnet-only account, nor Sonnet-only work on an account that lacks Sonnet', () => {
    const sonnet = input('sonnet', { models: ['sonnet', 'haiku'] });
    const opus = input('opus', { models: ['opus', 'haiku'] });
    const full = input('full');
    const hard = score([sonnet, opus, full], { needs: ['opus', 'sonnet'] });
    expect(byName(hard).sonnet.excluded).toBe('lane_mismatch');
    expect(byName(hard).opus.excluded).toBe('lane_mismatch');
    expect(order(hard)).toEqual(['full']);
    const light = score([sonnet, opus, full], { needs: ['sonnet'] });
    expect(order(light)).toEqual(['sonnet', 'full']);
    expect(byName(light).opus.excluded).toBe('lane_mismatch');
    // Urgency does not lift a model constraint; haiku is always enabled.
    expect(score([sonnet], { needs: ['opus'], urgent: true })[0].excluded).toBe('lane_mismatch');
    expect(lacksModels(['sonnet'], ['haiku'])).toBe(false);
    expect(lacksModels(['sonnet'], undefined)).toBe(false);
  });

  it('an account with no reading is neither favoured nor dropped, and never gives NaN', () => {
    const blind = input('blind', { five_hour_pct: null, five_hour_resets_at: null, seven_day_pct: null, seven_day_resets_at: null, burn_five_per_hour: null, burn_week_per_hour: null });
    const scores = score([input('busy', { five_hour_pct: 70 }), blind, input('free', { five_hour_pct: 5, seven_day_pct: 5 })]);
    expect(byName(scores).blind).toMatchObject({ score: NO_READING_BASE });
    expect(byName(scores).blind.excluded).toBeUndefined();
    expect(byName(scores).blind.parts).toMatchObject({ reading: 'none', projected_five: null, headroom_week: null });
    expect(order(scores)).toEqual(['free', 'blind', 'busy']);
    expect(scores.every((s) => Number.isFinite(s.score))).toBe(true);
  });

  it('a window without a reset time is projected over its whole length', () => {
    const [open] = score([input('x', { five_hour_pct: 10, five_hour_resets_at: null, burn_five_per_hour: 4 })]);
    expect(open.parts.projected_five).toBe(30); // 10 + 4 x 5 h
  });

  it('ties keep the input order', () => {
    expect(order(score([input('first'), input('second'), input('third')]))).toEqual(['first', 'second', 'third']);
  });
});

describe('the scored policy', () => {
  const c = (item: string, score: number | null) => ({ item, used: 50, weekResetsAt: null, score });
  it('orders by score, best first, unscored last, and leaves the other policies alone', () => {
    expect(POLICIES).toContain('scored');
    expect(orderBy('scored', [c('a', 40), c('b', 90), c('c', null), c('d', 65)])).toEqual(['b', 'd', 'a', 'c']);
    expect(orderBy('scored', [c('a', 50), c('b', 50)])).toEqual(['a', 'b']);
    const k = (key: string, used: number | null) => ({ item: key, used, weekResetsAt: null, key, score: used === null ? null : 100 - used });
    expect(orderBy('priority', [k('1', 5), k('2', 10), k('4', 50), k('3', 20)])).toEqual(['4', '3', '2']);
    expect(orderBy('balanced', [k('1', 30), k('2', 10)])).toEqual(['2', '1']);
  });

  it('is chosen by the setting and is not the default', async () => {
    const env = testEnv();
    expect(DEFAULT_POLICY).toBe('balanced');
    expect(await policyOf(env)).toBe('balanced');
    await env.DB.prepare("INSERT INTO settings (key, value, updated_at) VALUES ('dispatch_policy', 'scored', ?)").bind(iso(NOW)).run();
    expect(await policyOf(env)).toBe('scored');
  });
});

describe('readyTargets with the scored policy', () => {
  const ENV = {
    ROUTINE_FIRE_URL: 'https://api.test/fire-1', ROUTINE_FIRE_TOKEN: 'one', CLOUD_DISPATCH_TOKEN: 'dispatch-1',
    ROUTINE_FIRE_URL_2: 'https://api.test/fire-2', ROUTINE_FIRE_TOKEN_2: 'two', CLOUD_DISPATCH_TOKEN_2: 'dispatch-2',
    ROUTINE_FIRE_URL_3: 'https://api.test/fire-3', ROUTINE_FIRE_TOKEN_3: 'three', CLOUD_DISPATCH_TOKEN_3: 'dispatch-3', ROUTINE_PROJECTS_3: '',
  };
  type Raw = { exec: (sql: string) => void };
  const raw = (env: Env): Raw => (env.DB as unknown as { raw: Raw }).raw;
  async function setup(policy: string, extra: Partial<Env> = {}): Promise<Env> {
    const env = testEnv({ FILE_LINK_SECRET: 'test-secret', ...ENV, ...extra } as never);
    await env.DB.prepare("UPDATE projects SET github = 'example-org/acme-pad-order' WHERE id = 'pad-order'").run();
    if (policy) await env.DB.prepare("INSERT INTO settings (key, value, updated_at) VALUES ('dispatch_policy', ?, ?)").bind(policy, iso(NOW)).run();
    return env;
  }
  const put = (env: Env, account: string, five: number, fiveResetMin: number, week: number, weekResetH = 48) => raw(env).exec(
    `INSERT INTO claude_accounts (account, five_hour_pct, five_hour_resets_at, seven_day_pct, seven_day_resets_at, reading_at, machine, updated_at)
     VALUES ('${account}', ${five}, '${iso(NOW + fiveResetMin * MIN)}', ${week}, '${iso(NOW + weekResetH * H)}', '${iso(NOW - MIN)}', 'hub', '${iso(NOW)}')`);
  const names = async (env: Env) => (await readyTargets(env, NOW)).map((t) => t.name);

  it('orders by the score and changes with reset timing; balanced and priority keep their order', async () => {
    const scored = await setup('scored');
    put(scored, '1', 30, 180, 20);
    put(scored, '2', 50, 20, 20);
    put(scored, '3', 70, 180, 20);
    // 2 has a 5-hour window resetting in 20 minutes with quota left: it goes first although 1 has more headroom.
    expect(await names(scored)).toEqual(['account-2', 'account-1', 'account-3']);
    const balanced = await setup('balanced');
    put(balanced, '1', 30, 180, 20);
    put(balanced, '2', 50, 20, 20);
    put(balanced, '3', 70, 180, 20);
    expect(await names(balanced)).toEqual(['account-1', 'account-2', 'account-3']);
    const priority = await setup('priority');
    put(priority, '1', 30, 180, 20);
    put(priority, '2', 50, 20, 20);
    put(priority, '3', 70, 180, 20);
    expect(await names(priority)).toEqual(['account-3', 'account-2']); // 4,3,2,1: the fallback (1) waits, as before
    // The same readings with the reset far away: plain headroom order.
    const plain = await setup('scored');
    put(plain, '1', 30, 180, 20);
    put(plain, '2', 50, 180, 20);
    put(plain, '3', 70, 180, 20);
    expect(await names(plain)).toEqual(['account-1', 'account-2', 'account-3']);
  });

  it('keeps the reserve for urgent work: an account projected into it is left out until an urgent request waits', async () => {
    const env = await setup('scored');
    put(env, '1', 20, 180, 91); // weekly 91 % with no burn: projected 91 >= 90
    put(env, '2', 20, 180, 30);
    expect(await names(env)).toEqual(['account-2', 'account-3']); // 3 has no reading: neutral, after the account with room
    const ordinary = await assessTargets(env, NOW);
    expect(ordinary.accounts.find((a) => a.account === 'account-1')).toMatchObject({ ready: false, reason: 'reserve' });
    expect(ordinary.ready.map((t) => t.name)).not.toContain('account-1');
    await createRequest(ctxOf(env, OWNER), { ...FEATURE, priority: 'urgent', title: 'Việc khẩn' } as never);
    const urgent = await assessTargets(env, NOW);
    expect(urgent.urgent).toBe(true);
    expect(urgent.ready.map((t) => t.name)).toContain('account-1');
    expect(urgent.accounts.find((a) => a.account === 'account-1')).toMatchObject({ ready: true });
  });

  it('uses one definition of urgent: an incident (high-priority bug) releases the reserve like an urgent request', async () => {
    const env = await setup('scored');
    put(env, '1', 20, 180, 91);
    put(env, '2', 20, 180, 30);
    const bug = await createRequest(ctxOf(env, OWNER), { ...FEATURE, priority: 'high', title: 'Lỗi nghiêm trọng' } as never);
    await env.DB.prepare("UPDATE requests SET type = 'bug' WHERE id = ?").bind(bug.id).run();
    const found = await assessTargets(env, NOW);
    expect(found.urgent).toBe(true);
    expect(found.ready.map((t) => t.name)).toContain('account-1');
    // A feature of high priority is no incident: the reserve stays.
    const plain = await setup('scored');
    put(plain, '1', 20, 180, 91);
    put(plain, '2', 20, 180, 30);
    await createRequest(ctxOf(plain, OWNER), { ...FEATURE, priority: 'high', title: 'Việc ưu tiên cao' } as never);
    expect((await assessTargets(plain, NOW)).urgent).toBe(false);
  });

  it('releases the reserve only for urgent work the account may take: a dedicated account, and the models of the route', async () => {
    const env = await setup('scored', { ROUTINE_PROJECTS_3: 'site-backup', ROUTINE_PLAN_3: 'max' } as never);
    await env.DB.prepare("UPDATE projects SET github = 'example-org/site-backup' WHERE id = 'site-backup'").run();
    put(env, '1', 20, 180, 20);
    put(env, '2', 20, 180, 20);
    put(env, '3', 20, 180, 91); // dedicated to site-backup, inside its reserve
    await createRequest(ctxOf(env, OWNER), { ...FEATURE, priority: 'urgent', title: 'Việc khẩn của Acme' } as never);
    const elsewhere = await assessTargets(env, NOW);
    expect(elsewhere.urgent).toBe(true);
    expect(elsewhere.accounts.find((a) => a.account === 'account-3')).toMatchObject({ ready: false, reason: 'reserve' });
    await createRequest(ctxOf(env, OWNER), { ...FEATURE, project_id: 'site-backup', priority: 'urgent', title: 'Việc khẩn của SR' } as never);
    expect((await assessTargets(env, NOW)).accounts.find((a) => a.account === 'account-3')).toMatchObject({ ready: true });
    const u = { id: 1, org: 'acme', project: 'pad-order' };
    const opus = { model: 'opus', reviewer: 'opus' } as never;
    expect(takesUrgent(env, 'account-3', { ...u, project: 'pad-order' }, undefined)).toBe(false); // dedicated to site-backup
    expect(takesUrgent(await setup('scored'), 'account-3', u, opus)).toBe(false); // Pro: Sonnet only
    expect(takesUrgent(env, 'account-1', u, opus)).toBe(true);
    expect(takesUrgent(env, 'account-1', u, undefined)).toBe(true);
  });

  it('under another policy the reserve is only reported, not applied', async () => {
    const env = await setup('balanced');
    put(env, '1', 20, 180, 91);
    put(env, '2', 20, 180, 30);
    const found = await assessTargets(env, NOW);
    expect(found.ready.map((t) => t.name)).toContain('account-1');
    expect(found.accounts.find((a) => a.account === 'account-1')?.parts).toMatchObject({ over_reserve: true });
  });

  it('keeps the model lanes: Opus work leaves the Pro, Sonnet-only account 3 out, under every policy', async () => {
    for (const policy of ['scored', 'balanced', 'priority']) {
      const env = await setup(policy);
      put(env, '1', 20, 180, 20);
      put(env, '2', 20, 180, 20);
      put(env, '3', 20, 180, 20);
      const hard = await assessTargets(env, NOW, { needs: ['opus', 'sonnet'] });
      expect(hard.ready.map((t) => t.name), policy).not.toContain('account-3');
      expect(hard.accounts.find((a) => a.account === 'account-3'), policy).toMatchObject({ ready: false, reason: 'lane_mismatch' });
      const light = await assessTargets(env, NOW, { needs: ['sonnet'] });
      expect(light.accounts.find((a) => a.account === 'account-3')?.reason, policy).not.toBe('lane_mismatch');
    }
  });

  it('an account with no reading and no usage data is scored neutral and still woken', async () => {
    const env = await setup('scored', { ROUTINE_FIRE_URL_2: undefined, ROUTINE_FIRE_URL_3: undefined } as never);
    const found = await assessTargets(env, NOW);
    expect(found.ready.map((t) => t.name)).toEqual(['account-1']);
    expect(found.accounts[0]).toMatchObject({ ready: true, score: NO_READING_BASE, parts: { reading: 'none', burn: 'unavailable, assumed 0' } });
  });

  it('the burn of the cloud sessions lowers the projection of an account with a real reading', async () => {
    const env = await setup('scored', { ROUTINE_FIRE_URL_2: undefined, ROUTINE_FIRE_URL_3: undefined } as never);
    put(env, '1', 40, 240, 20);
    const before = (await assessTargets(env, NOW)).accounts[0];
    expect(before.parts).toMatchObject({ burn: 'unavailable, assumed 0', projected_five: 40 });
    // 80 USD of cloud-a1 usage in the 08:00-16:00 UTC slot: 6.3 points per hour of a Max 5-hour window (160 USD), rounded.
    raw(env).exec(`INSERT INTO ai_session_usage (session_id, day, slot, model, machine, list_cost_usd, received_at)
      VALUES ('s1', '2026-11-24', 8, 'claude-opus', 'cloud-a1', 80, '${iso(NOW)}')`);
    const after = (await assessTargets(env, NOW)).accounts[0];
    expect(after.parts).toMatchObject({ burn: 'measured', projected_five: 65.2 }); // 40 + 6.3 x 4 h
    expect(after.score as number).toBeLessThan(before.score as number);
  });
});

describe('tuning bounds of the scoring knobs', () => {
  it('has the documented defaults', () => {
    expect(DEFAULT_TUNING).toMatchObject({ reset_soon_minutes: 45, week_reset_soon_hours: 6, reserve_pct: 10, decision_log_keep: 200 });
  });
});
