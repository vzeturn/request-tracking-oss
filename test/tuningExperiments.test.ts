import { describe, expect, it } from 'vitest';
import { callTool, TOOLS } from '../src/mcp/tools';
import { setAccountConfig } from '../src/services/accountConfig';
import { buildScorecard, runWeeklyScorecard, scorecardText } from '../src/services/dispatchScorecard';
import { loadTuning, setDispatchTuning } from '../src/services/dispatchTuning';
import { createRequest } from '../src/services/requests';
import { activeExperiments, evaluateExperiments, recentExperiments, startExperiment, tuningLog } from '../src/services/tuningExperiments';
import { knobOf } from '../src/services/tuningKnobs';
import { judge, metricsOf, percentile, type Metrics } from '../src/services/tuningMetrics';
import { proposeTuning, stepWithin, worstMetric } from '../src/services/tuningProposer';
import { reportWeek } from '../src/services/weeklyReport';
import { AGENT, FEATURE, OWNER, PARTNER, ctxOf, testEnv } from './d1';

/** RT-1049 (ADR 0136): dispatch knob changes are experiments with bounds and expiry; bad metrics put the old value back. */
const HOUR = 3_600_000;
const NOW = Date.parse('2026-11-25T12:00:00Z');

const metrics = (over: Partial<Metrics> = {}): Metrics => ({
  samples: 20, empty_pct: 10, cost_per_first_accepted_usd: 2, rework_pct: 5, lead_p90_hours: 10, lead_samples: 20, ...over,
});

async function setup() {
  const env = testEnv();
  const made = await createRequest(ctxOf(env, PARTNER), { ...FEATURE, title: 'Yêu cầu cho sổ' });
  return { env, id: made.id };
}

/** Settled ledger rows granted at `at`: n of `outcome`, each costing `cost`. */
async function ledger(env: ReturnType<typeof testEnv>, id: number, at: number, outcome: string, n: number, cost = 1, rework = 0, failed = 0) {
  for (let i = 0; i < n; i += 1) {
    await env.DB.prepare(
      `INSERT INTO dispatch_outcomes (request_id, project_id, account, tier, model, effort, reviewer, granted_at, settled_at, outcome, cost_usd, rework, failed_rounds)
       VALUES (?, 'pad-order', 'account-1', 'standard', 'sonnet', 'medium', 'opus', ?, ?, ?, ?, ?, ?)`,
    ).bind(id, new Date(at).toISOString(), new Date(at + 600_000).toISOString(), outcome, cost, rework, failed).run();
  }
}

describe('metrics and verdict (pure)', () => {
  it('computes the target metrics of settled rows', () => {
    const m = metricsOf([
      { outcome: 'delivered', rework: 0, failed_rounds: 0, cost_usd: 2 },
      { outcome: 'delivered', rework: 1, failed_rounds: 0, cost_usd: 2 },
      { outcome: 'empty', rework: 0, failed_rounds: 0, cost_usd: 0 },
      { outcome: 'returned', rework: 0, failed_rounds: 0, cost_usd: 1 },
    ], [1, 2, 3, 4, 10]);
    expect(m).toMatchObject({ samples: 4, empty_pct: 25, rework_pct: 50, cost_per_first_accepted_usd: 5, lead_p90_hours: 10, lead_samples: 5 });
    expect(percentile([], 90)).toBeNull();
    expect(percentile([5, 1, 3], 50)).toBe(3);
  });

  it('judges worse by any one metric beyond the guard, insufficient on thin data, ok otherwise', () => {
    const base = metrics();
    expect(judge(base, metrics({ samples: 2 })).verdict).toBe('insufficient');
    expect(judge(base, metrics()).verdict).toBe('ok');
    expect(judge(base, metrics({ empty_pct: 16 }))).toMatchObject({ verdict: 'worse', reasons: [expect.stringContaining('phiên rỗng')] });
    expect(judge(base, metrics({ rework_pct: 11 })).verdict).toBe('worse');
    expect(judge(base, metrics({ cost_per_first_accepted_usd: 2.6 })).verdict).toBe('worse');
    expect(judge(base, metrics({ cost_per_first_accepted_usd: 2.4 })).verdict).toBe('ok');
    expect(judge(base, metrics({ lead_p90_hours: 13 })).verdict).toBe('worse');
    expect(judge(metrics({ empty_pct: null }), metrics({ empty_pct: 90 })).verdict).toBe('ok'); // no baseline for it: not compared
  });
});

describe('experiment on a knob change', () => {
  it('set_dispatch_tuning on a tunable knob applies it as a bounded experiment with an expiry', async () => {
    const { env } = await setup();
    const out = await setDispatchTuning(ctxOf(env, OWNER), { min_queue_to_wake: 4, experiment_hours: 12 }, NOW) as { experiments: Array<Record<string, unknown>> };
    expect((await loadTuning(env)).min_queue_to_wake).toBe(4);
    expect(out.experiments).toHaveLength(1);
    const [e] = await activeExperiments(env);
    expect(e).toMatchObject({ knob: 'min_queue_to_wake', old_value: null, new_value: 4, lower_bound: 1, upper_bound: 20, source: 'owner' });
    expect(Date.parse(e!.expires_at)).toBe(NOW + 12 * HOUR);
    expect(e!.baseline).toMatchObject({ samples: 0 });
  });

  it('refuses a value outside the range or an expiry outside 1-168 h, and leaves the knob alone', async () => {
    const { env } = await setup();
    await expect(setDispatchTuning(ctxOf(env, OWNER), { min_queue_to_wake: 99 }, NOW)).rejects.toThrow(/min_queue_to_wake/);
    await expect(setDispatchTuning(ctxOf(env, OWNER), { min_queue_to_wake: 3, experiment_hours: 500 }, NOW)).rejects.toThrow(/experiment_hours/);
    await expect(setDispatchTuning(ctxOf(env, PARTNER), { min_queue_to_wake: 3 }, NOW)).rejects.toThrow();
    expect((await loadTuning(env)).min_queue_to_wake).toBe(2);
    expect(await activeExperiments(env)).toHaveLength(0);
  });

  it('puts the old value back when the metrics got worse than the baseline', async () => {
    const { env, id } = await setup();
    await ledger(env, id, NOW - 12 * HOUR, 'delivered', 10, 1);
    await setDispatchTuning(ctxOf(env, OWNER), { fires_per_hour: 12 }, NOW);
    expect((await loadTuning(env)).fires_per_hour).toBe(12);
    await ledger(env, id, NOW + HOUR, 'empty', 6, 0);
    await ledger(env, id, NOW + HOUR, 'delivered', 2, 1);
    const report = await evaluateExperiments(env, NOW + 3 * HOUR);
    expect(report).toMatchObject({ checked: 1, reverted: 1 });
    expect((await loadTuning(env)).fires_per_hour).toBe(25); // the default again: it was unset before
    const [done] = await recentExperiments(env, 1);
    expect(done).toMatchObject({ status: 'reverted' });
    expect(JSON.stringify(done!.result)).toContain('phiên rỗng');
    expect((await tuningLog(env)).map((l) => l.kind)).toEqual(expect.arrayContaining(['started', 'reverted']));
  });

  it('keeps a good trial at expiry, and a stale owner trial with no data; a cron trial with no data goes back', async () => {
    const { env, id } = await setup();
    await ledger(env, id, NOW - 12 * HOUR, 'delivered', 10, 1);
    await setDispatchTuning(ctxOf(env, OWNER), { session_idle_minutes: 20 }, NOW);
    await ledger(env, id, NOW + HOUR, 'delivered', 8, 1);
    await evaluateExperiments(env, NOW + 2 * HOUR);
    expect(await activeExperiments(env)).toHaveLength(1); // not expired, not worse: runs on
    await evaluateExperiments(env, NOW + 25 * HOUR);
    expect((await recentExperiments(env, 1))[0]).toMatchObject({ status: 'kept' });
    expect((await loadTuning(env)).session_idle_minutes).toBe(20);

    await startExperiment(env, { knob: 'session_max_batches', value: 3, source: 'cron', actor: 'system:autotune' }, NOW + 30 * HOUR);
    await evaluateExperiments(env, NOW + 60 * HOUR); // expired with no hand-overs measured
    expect((await recentExperiments(env, 1))[0]).toMatchObject({ knob: 'session_max_batches', status: 'reverted' });
    expect((await loadTuning(env)).session_max_batches).toBe(4);

    await setDispatchTuning(ctxOf(env, OWNER), { reserve_pct: 15 }, NOW + 70 * HOUR);
    await evaluateExperiments(env, NOW + 100 * HOUR); // owner's change, nothing measured against it: stays
    expect((await recentExperiments(env, 1))[0]).toMatchObject({ knob: 'reserve_pct', status: 'kept' });
    expect((await loadTuning(env)).reserve_pct).toBe(15);
  });

  it('does not revert over a value someone changed by hand during the trial; a reset cancels the trial', async () => {
    const { env, id } = await setup();
    await ledger(env, id, NOW - 12 * HOUR, 'delivered', 10, 1);
    await setDispatchTuning(ctxOf(env, OWNER), { batch_silent_minutes: 90 }, NOW);
    await knobOf('batch_silent_minutes')!.write(env, 45, new Date(NOW).toISOString());
    await ledger(env, id, NOW + HOUR, 'empty', 8, 0);
    expect(await evaluateExperiments(env, NOW + 2 * HOUR)).toMatchObject({ superseded: 1, reverted: 0 });
    expect((await loadTuning(env)).batch_silent_minutes).toBe(45);

    await setDispatchTuning(ctxOf(env, OWNER), { priority_age_boost_minutes: 120 }, NOW);
    await setDispatchTuning(ctxOf(env, OWNER), { priority_age_boost_minutes: null }, NOW);
    expect(await activeExperiments(env)).toHaveLength(0);
    expect((await recentExperiments(env, 1))[0]).toMatchObject({ status: 'cancelled' });
  });

  it('a new trial on the same knob supersedes the running one and still goes back to the settled value', async () => {
    const { env } = await setup();
    await setDispatchTuning(ctxOf(env, OWNER), { min_queue_to_wake: 3 }, NOW);
    await setDispatchTuning(ctxOf(env, OWNER), { min_queue_to_wake: 4 }, NOW + HOUR);
    const [e] = await activeExperiments(env);
    expect(e).toMatchObject({ new_value: 4, old_value: null });
    expect((await recentExperiments(env, 5)).filter((x) => x.status === 'superseded')).toHaveLength(1);
  });

  it('set_account_config caps become experiments bounded 0-50 and put back when worse', async () => {
    const { env, id } = await setup();
    await ledger(env, id, NOW - 12 * HOUR, 'delivered', 10, 1);
    await setAccountConfig(ctxOf(env, OWNER), { account: '2', sessions: 8 }, NOW);
    const [e] = await activeExperiments(env);
    expect(e).toMatchObject({ knob: 'account:2:sessions', old_value: null, new_value: 8, lower_bound: 0, upper_bound: 50 });
    await ledger(env, id, NOW + HOUR, 'empty', 8, 0);
    await evaluateExperiments(env, NOW + 2 * HOUR);
    const stored = JSON.parse((await env.DB.prepare("SELECT value FROM settings WHERE key = 'account_config_account-2'").first<string>('value')) ?? '{}') as Record<string, unknown>;
    expect(stored.sessions).toBeUndefined();
    expect((await recentExperiments(env, 1))[0]).toMatchObject({ status: 'reverted' });
  });
});

describe('cron proposals', () => {
  it('picks the worst metric, steps one knob inside the safe band, journals it and runs one at a time', async () => {
    const { env, id } = await setup();
    await ledger(env, id, NOW - 2 * 24 * HOUR, 'empty', 5, 0);
    await ledger(env, id, NOW - 2 * 24 * HOUR, 'delivered', 10, 1);
    expect(worstMetric(metrics())).toMatchObject({ key: 'cost_per_first_accepted_usd' });
    const result = await proposeTuning(env, NOW);
    expect(result).toMatchObject({ started: { knob: 'min_queue_to_wake', old_value: null, new_value: 3, source: 'cron', lower_bound: 1, upper_bound: 4 } });
    expect((await tuningLog(env)).map((l) => l.kind)).toEqual(expect.arrayContaining(['proposed', 'started']));
    expect(await proposeTuning(env, NOW + HOUR)).toMatchObject({ skipped: expect.stringContaining('đang có thử nghiệm') });
  });

  it('skips on thin data, when autotune is off, and does not retry a step that was reverted', async () => {
    const { env, id } = await setup();
    expect(await proposeTuning(env, NOW)).toMatchObject({ skipped: expect.stringContaining('mỏng') });
    await ledger(env, id, NOW - 2 * 24 * HOUR, 'empty', 5, 0);
    await ledger(env, id, NOW - 2 * 24 * HOUR, 'delivered', 10, 1);
    await env.DB.prepare("INSERT INTO settings (key, value, updated_at) VALUES ('autotune.enabled', 'off', '')").run();
    expect(await proposeTuning(env, NOW)).toEqual({ skipped: 'autotune tắt' });
    await env.DB.prepare("UPDATE settings SET value = 'on' WHERE key = 'autotune.enabled'").run();
    await env.DB.prepare(
      `INSERT INTO tuning_experiments (knob, old_value, new_value, lower_bound, upper_bound, source, started_at, expires_at, ended_at, status)
       VALUES ('min_queue_to_wake', '2', '3', 1, 4, 'cron', ?, ?, ?, 'reverted')`,
    ).bind(new Date(NOW - 20 * HOUR).toISOString(), new Date(NOW - 8 * HOUR).toISOString(), new Date(NOW - 10 * HOUR).toISOString()).run();
    const next = await proposeTuning(env, NOW);
    expect(next).toMatchObject({ started: { knob: 'fires_per_hour', new_value: 23 } }); // min_queue_to_wake up was reverted: next move
  });

  it('never leaves the safe band', () => {
    expect(stepWithin(4, 1, 1, 1, 4)).toBeNull();
    expect(stepWithin(1, -1, 1, 1, 4)).toBeNull();
    expect(stepWithin(3, 1, 1, 1, 4)).toBe(4);
    expect(stepWithin(0.25, 1, 0.05, 0.05, 0.25)).toBeNull();
    expect(stepWithin(20, 1, 15, 10, 28)).toBe(28);
  });
});

describe('tools', () => {
  const text = (r: { content: Array<{ text: string }> }) => JSON.parse(r.content[0]!.text) as Record<string, unknown>;

  it('get_tuning_experiments reads for staff, set_autotune is for the owner or the iMac AI, partners get neither', async () => {
    const { env } = await setup();
    await setDispatchTuning(ctxOf(env, OWNER), { min_queue_to_wake: 3 }, Date.now());
    const read = text(await callTool(env, ctxOf(env, AGENT), 'get_tuning_experiments', {}) as never) as { active: unknown[]; knobs: unknown[]; autotune: boolean };
    expect(read.active).toHaveLength(1);
    expect(read.knobs.length).toBeGreaterThan(5);
    expect(await callTool(env, ctxOf(env, PARTNER), 'get_tuning_experiments', {})).toMatchObject({ isError: true });
    expect(await callTool(env, ctxOf(env, PARTNER), 'set_autotune', { enabled: false })).toMatchObject({ isError: true });
    expect(text(await callTool(env, ctxOf(env, OWNER), 'set_autotune', { enabled: false }) as never)).toMatchObject({ autotune: false });
    expect(TOOLS.some((t) => t.name === 'get_dispatch_scorecard')).toBe(true);
  });

  it('set_dispatch_tuning through the tool starts the experiment and reports its bounds', async () => {
    const { env } = await setup();
    const out = text(await callTool(env, ctxOf(env, AGENT), 'set_dispatch_tuning', { fires_per_hour: 20, experiment_hours: 6 }) as never) as { experiments: Array<Record<string, unknown>> };
    expect(out.experiments[0]).toMatchObject({ knob: 'fires_per_hour', old: null, new: 20, lower: 1, upper: 200 });
    expect(await callTool(env, ctxOf(env, AGENT), 'set_dispatch_tuning', { fires_per_hour: 500 })).toMatchObject({ isError: true });
  });
});

describe('weekly self-assessment', () => {
  const MONDAY = Date.parse('2026-11-23T02:00:00Z'); // Monday 09:00 Vietnam time: the report of the week before is due

  it('measures the nine criteria, stores once per week and posts once', async () => {
    const { env, id } = await setup();
    const week = reportWeek(MONDAY);
    const at = Date.parse(week.from) + 2 * HOUR;
    await ledger(env, id, at, 'delivered', 9, 0.5);
    await ledger(env, id, at, 'empty', 1, 0);
    const card = await buildScorecard(env, week.from, week.to, week.label, MONDAY);
    expect(card.total).toBe(9);
    expect(card.criteria.find((c) => c.key === 'empty_sessions')).toMatchObject({ value: 10, met: false });
    expect(card.criteria.find((c) => c.key === 'cost_per_request')).toMatchObject({ value: 0.5, met: true });
    expect(card.criteria.find((c) => c.key === 'owner_touches')).toMatchObject({ value: 0, met: true });
    expect(scorecardText(card)).toContain(`tuần ${week.label}`);

    const posts: string[] = [];
    const post = async (text: string) => { posts.push(text); };
    expect(await runWeeklyScorecard(env, Date.parse('2026-11-22T18:00:00Z'), post)).toMatchObject({ built: false, posted: false }); // not due yet
    expect(await runWeeklyScorecard(env, MONDAY, post)).toMatchObject({ built: true, posted: true });
    expect(await runWeeklyScorecard(env, MONDAY + HOUR, post)).toMatchObject({ built: false, posted: false });
    expect(posts).toHaveLength(1);
    expect((await env.DB.prepare('SELECT COUNT(*) AS n FROM dispatch_scorecards').first<{ n: number }>())?.n).toBe(1);
  });

  it('a post that fails is retried on the next run, not lost', async () => {
    const { env } = await setup();
    await expect(runWeeklyScorecard(env, MONDAY, async () => { throw new Error('discord down'); })).rejects.toThrow('discord down');
    const posts: string[] = [];
    expect(await runWeeklyScorecard(env, MONDAY + HOUR, async (t) => { posts.push(t); })).toMatchObject({ built: false, posted: true });
    expect(posts).toHaveLength(1);
  });
});
