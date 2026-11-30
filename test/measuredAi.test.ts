import { describe, expect, it } from 'vitest';
import type { Env } from '../src/env';
import { runCostRollup } from '../src/services/costRollup';
import { priceMeasured, splitByRequest } from '../src/services/measuredAi';
import { ingestSessionUsage } from '../src/services/sessionUsage';
import { getCostMonth, ingestStatement, logWork } from '../src/services/work';
import { createRequest } from '../src/services/requests';
import { FEATURE, OWNER, PARTNER, ctxOf, testEnv } from './d1';
import { withAiUsage } from './migrate0066';

const vn = (day: string, hour: number, minute = 0): number =>
  Date.parse(`${day}T${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}:00.000+07:00`);

/** 1M fresh input tokens on Opus 5.5 = 4 USD at list price. */
const push = (env: Env, session: string, day: string, slot: number, project: string, millions = 1, machine = 'imac') =>
  ingestSessionUsage(env, { machine, records: [{ session_id: session, day, slot, model: 'claude-opus-5-5', project_id: project, input_tokens: millions * 1_000_000 }] });

const run = (env: Env, slot: string) =>
  env.DB.prepare('SELECT logged_vnd, ai_measured_vnd, sources FROM cost_runs WHERE slot = ?').bind(slot)
    .first<{ logged_vnd: number; ai_measured_vnd: number; sources: string }>();

describe('measured coding-session AI in the 8-hour rollup (RT-0391, ADR 0066)', () => {
  it('counts only slots that ended before the window, apart from the logged cost', async () => {
    const env = withAiUsage(testEnv());
    await ingestStatement(env, { month: '2026-11', total_vnd: 0, usd_vnd: 26_000, projects: [] });
    await logWork(ctxOf(env, OWNER), { project_id: 'pad-order', kind: 'labor', description: 'Việc buổi sáng', hours: 1, amount_vnd: 500_000, month: '2026-11' });
    await push(env, 'a', '2026-11-20', 16, 'pad-order');
    await push(env, 'b', '2026-11-21', 0, 'site-backup');
    await push(env, 'c', '2026-11-21', 8, 'site-backup', 5); // the slot still running at 08:05
    await push(env, 'd', '2026-10-31', 16, 'site-backup', 5); // last month
    expect(await runCostRollup(env, vn('2026-11-21', 8, 5))).toMatchObject({ ran: true, slot: '2026-11-21T08' });
    const row = (await run(env, '2026-11-21T08'))!;
    expect(row.logged_vnd).toBe(500_000);
    expect(row.ai_measured_vnd).toBe(2 * 4 * 26_000); // 8 USD in all, under the plan: list price
    const trace = JSON.parse(row.sources).ai_measured;
    expect(trace).toMatchObject({ rows: 2, factor: 1, by_org: { acme: 104_000, sr: 104_000 }, usd_vnd: { value: 26_000, from: 'statement 2026-11' } });
    expect(trace.defaults_used).toEqual(['ai_min_list_factor', 'ai_plan_cap_usd']);

    // A second tick in the same window, after more pushes, leaves the run as it was.
    await push(env, 'b', '2026-11-21', 0, 'site-backup', 3, 'cloud');
    expect((await runCostRollup(env, vn('2026-11-21', 9))).ran).toBe(false);
    expect(await run(env, '2026-11-21T08')).toEqual(row);

    // The next window counts the slot that has since ended, and the re-pushed session once.
    await runCostRollup(env, vn('2026-11-21', 16, 1));
    expect((await run(env, '2026-11-21T16'))!.ai_measured_vnd).toBe((1 + 3 + 5) * 4 * 26_000);
  });

  it('shows the owner every organisation with the trace, and a partner only their own', async () => {
    const env = withAiUsage(testEnv());
    await ingestStatement(env, { month: '2026-11', total_vnd: 0, usd_vnd: 26_000, projects: [] });
    await push(env, 'a', '2026-11-20', 16, 'pad-order');
    await push(env, 'b', '2026-11-20', 16, 'site-backup', 2);
    await runCostRollup(env, vn('2026-11-21', 0, 5));
    const owner = await getCostMonth(ctxOf(env, OWNER), '2026-11');
    expect(owner.latest_run).toMatchObject({ slot: '2026-11-21T00', ai_measured_vnd: 3 * 4 * 26_000, trace: { ai_rows: 2 } });
    expect(owner.logged_total_vnd).toBe(0);
    const partner = await getCostMonth(ctxOf(env, PARTNER), '2026-11');
    expect(partner.latest_run).toMatchObject({ ai_measured_vnd: 4 * 26_000, trace: null });
  });

  it('leaves AI unpriced, not invented, without an exchange rate', async () => {
    const env = withAiUsage(testEnv());
    await push(env, 'a', '2026-11-20', 16, 'pad-order');
    expect((await runCostRollup(env, vn('2026-11-21', 0, 5))).ran).toBe(true);
    const trace = JSON.parse((await run(env, '2026-11-21T00'))!.sources).ai_measured;
    expect(trace).toMatchObject({ total_vnd: 0, usd_vnd: null, rows: 1 });
    expect(trace.note).toMatch(/tỷ giá/);
  });
});

describe('measured AI price rule', () => {
  const sums = (a: number, b: number) => [
    { project_id: 'a', org: 'acme', usd: a, rows: 1 }, { project_id: 'b', org: 'sr', usd: b, rows: 1 },
  ];
  it('charges list price × max(plan share, 0.3), capped per project at one plan', () => {
    const r = priceMeasured(sums(1000, 500), null, { usd_vnd: '25000', min_factor: '', cap_usd: '' });
    expect(r.by_project).toEqual({ a: 200 * 25_000, b: 150 * 25_000 });
    expect(r).toMatchObject({ factor: 0.3, usd_vnd: { from: 'setting' } });
  });
  it('takes the plan share above the floor, and the statement over a setting', () => {
    const r = priceMeasured(sums(400, 200), { month: '2026-11', usd_vnd: 26_000, assumptions: { ai_plan_cap_usd: 300 } }, { usd_vnd: '25000', min_factor: '', cap_usd: '' });
    expect(r.by_project).toEqual({ a: 200 * 26_000, b: 100 * 26_000 });
    expect(r).toMatchObject({ factor: 0.5, ai_plan_cap_usd: { value: 300, from: 'statement 2026-11' }, defaults_used: ['ai_min_list_factor'] });
  });
});

describe('measured AI per request (RT-0605, ADR 0095)', () => {
  const tie = (env: Env, session: string, ...requests: number[]) => env.DB.batch(requests.map((id) =>
    env.DB.prepare("INSERT INTO ai_session_requests (session_id, request_id, account, created_at) VALUES (?, ?, 'account-1', '2026-11-21T00:00:00Z')").bind(session, id)));
  const requests = async (env: Env, count: number) => {
    for (let i = 0; i < count; i += 1) await createRequest(ctxOf(env, PARTNER), { ...FEATURE, title: `Yêu cầu số ${i + 1} của đối tác` });
  };

  it('splits a tied session evenly over its requests and leaves the total alone', async () => {
    const env = withAiUsage(testEnv());
    await ingestStatement(env, { month: '2026-11', total_vnd: 0, usd_vnd: 26_000, projects: [] });
    await requests(env, 3);
    await push(env, 'lead', '2026-11-20', 16, 'pad-order', 1, 'cloud-a1'); // 4 USD, tied to RT-0001 and RT-0002
    await push(env, 'other', '2026-11-20', 16, 'pad-order', 2); // 8 USD, not tied: project level only
    await push(env, 'late', '2026-11-21', 8, 'pad-order', 1, 'cloud-a1'); // slot still running: not counted yet
    await tie(env, 'lead', 1, 2);
    await tie(env, 'late', 3);
    await runCostRollup(env, vn('2026-11-21', 8, 5));
    const row = (await run(env, '2026-11-21T08'))!;
    const trace = JSON.parse(row.sources).ai_measured;
    expect(row.ai_measured_vnd).toBe(3 * 4 * 26_000);
    expect(trace.by_request).toEqual({ 'RT-0001': 2 * 26_000, 'RT-0002': 2 * 26_000 });
    const owner = await getCostMonth(ctxOf(env, OWNER), '2026-11');
    expect(owner.latest_run?.trace?.ai_by_request).toEqual({ 'RT-0001': 2 * 26_000, 'RT-0002': 2 * 26_000 });
  });

  it('never charges a request for a session\'s spend in another project', async () => {
    const env = withAiUsage(testEnv());
    await ingestStatement(env, { month: '2026-11', total_vnd: 0, usd_vnd: 26_000, projects: [] });
    await requests(env, 1); // RT-0001, project pad-order
    await push(env, 'lead', '2026-11-20', 16, 'pad-order', 1, 'cloud-a1');
    await push(env, 'lead', '2026-11-20', 8, 'site-backup', 2, 'cloud-a1'); // another slot of the same session, other project
    await tie(env, 'lead', 1);
    await runCostRollup(env, vn('2026-11-21', 8, 5));
    const trace = JSON.parse((await run(env, '2026-11-21T08'))!.sources).ai_measured;
    expect(trace.by_request).toEqual({ 'RT-0001': 4 * 26_000 });
  });

  it('follows the project cap and never sums above the priced total', () => {
    const sums = [{ project_id: 'a', org: 'acme', usd: 1000, rows: 3 }];
    const priced = priceMeasured(sums, null, { usd_vnd: '25000', min_factor: '', cap_usd: '' });
    expect(priced.by_project).toEqual({ a: 200 * 25_000 }); // capped at one plan
    const split = splitByRequest(priced.by_project, sums, [
      { session_id: 's', project_id: 'a', usd: 500, request_id: 1 },
      { session_id: 's', project_id: 'a', usd: 500, request_id: 2 },
      { session_id: 's', project_id: 'a', usd: 500, request_id: 3 },
    ]);
    // Half the project's list price, so half its capped price, in three even parts (rounded down).
    expect(split).toEqual({ 'RT-0001': 833_333, 'RT-0002': 833_333, 'RT-0003': 833_333 });
    expect(Object.values(split).reduce((t, v) => t + v, 0)).toBeLessThanOrEqual(priced.total_vnd);
  });
});
