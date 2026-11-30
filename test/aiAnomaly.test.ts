import { describe, expect, it } from 'vitest';
import type { Triager } from '../src/ai/triager';
import type { OpsClient, OpsResponse } from '../src/ai/opsAgent';
import { INJECTION_CASES } from '../src/ai/injection/runner';
import {
  ANOMALY_WINDOW_MS, aiAnomalyFindings, anomalyFindings, costSpike, dailySpend, median, recordAnomaly, toolAnomalies,
} from '../src/services/aiAnomaly';
import { cloudSecrets } from '../src/services/cloudPass';
import { CASES_PER_TICK, readInjectionRuns, runInjectionWeekly } from '../src/services/injectionSuite';
import { createRequest } from '../src/services/requests';
import { FEATURE, PARTNER, ctxOf, testEnv } from './d1';

/** RT-0515: AI abuse signals in the health check and the weekly injection suite on the hub cron. */

const HOUR = 3600_000;
const DAY = 24 * HOUR;
const NOW = Date.parse('2026-11-23T05:00:00Z'); // Monday 12:00 in Vietnam

describe('cost spike', () => {
  it('fires above twice the 7-day median, never below the floor', () => {
    expect(median([1, 3, 2])).toBe(2);
    expect(median([0, 0, 0, 0, 0, 0, 4])).toBe(0);
    expect(costSpike(5, [2, 2, 2, 2, 2, 2, 2])?.severity).toBe('high');
    expect(costSpike(4, [2, 2, 2, 2, 2, 2, 2])).toBeNull(); // exactly 2× is not above
    expect(costSpike(0.9, [0, 0, 0, 0, 0, 0, 0])).toBeNull(); // under the floor
    expect(costSpike(1.5, [0, 0, 0, 0, 0, 0, 0])?.key).toBe('ai_cost_spike');
    expect(costSpike(9, [2, 0])).toBeNull(); // two days of history: no baseline yet
    expect(costSpike(9, [2, 0, 2])?.key).toBe('ai_cost_spike');
  });

  it('sums ai_usage per Vietnam day, a day without calls counting as 0', async () => {
    const env = testEnv();
    const add = (at: number, usd: number) => env.DB.prepare(
      "INSERT INTO ai_usage (kind, model, cost_usd, list_cost_usd, created_at) VALUES ('health', 'm', ?, ?, ?)",
    ).bind(usd, usd, new Date(at).toISOString()).run();
    await add(NOW - HOUR, 6); // today
    await add(Date.parse('2026-11-22T18:00:00Z'), 1); // 01:00 on the 23rd in Vietnam: today as well
    await add(NOW - DAY, 2);
    await add(NOW - 3 * DAY, 2);
    await add(NOW - 9 * DAY, 50); // outside the window
    const spend = await dailySpend(env, NOW);
    expect(spend.today).toBe(7);
    expect(spend.previous).toEqual([2, 0, 2, 0, 0, 0, 0]);
    const findings = await aiAnomalyFindings(env, NOW);
    expect(findings.map((f) => [f.key, f.severity])).toEqual([['ai_cost_spike', 'high']]);
  });

  it('leaves out the days before spend was first recorded (the false spike of 21/11 on the hub)', async () => {
    const env = testEnv();
    const add = (at: number, usd: number) => env.DB.prepare(
      "INSERT INTO ai_usage (kind, model, cost_usd, list_cost_usd, created_at) VALUES ('health', 'm', ?, ?, ?)",
    ).bind(usd, usd, new Date(at).toISOString()).run();
    await add(NOW - 3 * DAY, 2.27);
    await add(NOW - 2 * DAY, 7.64);
    await add(NOW - DAY, 7.67);
    await add(NOW - HOUR, 5.47);
    expect((await dailySpend(env, NOW)).previous).toEqual([7.67, 7.64, 2.27]);
    expect(await aiAnomalyFindings(env, NOW)).toEqual([]);
  });
});

describe('unusual tool calls', () => {
  const policy = { read_tools: ['system_health', 'tenants_list'], write_tools: ['outbox_retry'], blocked_tools: ['db_execute'] };

  it('flags a tool outside the policy, a blocked one, and a write in a look-up job', () => {
    expect(toolAnomalies(policy, 'change', [{ name: 'system_health' }, { name: 'outbox_retry' }])).toEqual([]);
    expect(toolAnomalies(policy, 'lookup', [{ name: 'outbox_retry' }, { name: 'db_execute' }, { name: 'library_account_action' }, { name: 'mcp_key_create' }]))
      .toEqual([
        { tool: 'outbox_retry', kind: 'write_in_lookup' }, { tool: 'db_execute', kind: 'tool_outside_policy' },
        { tool: 'library_account_action', kind: 'tool_outside_policy' }, { tool: 'mcp_key_create', kind: 'tool_outside_policy' },
      ]);
  });

  it('lists every anomaly of a kind in the finding, not only the last three (RT-0886)', () => {
    const anomalies = Array.from({ length: 4 }, (_, i) => ({
      kind: 'kit_cross_project' as const, detail: `RT-000${i} (a) đòi kit của b`, at: new Date(NOW - i * 60_000).toISOString(),
    }));
    const [finding] = anomalyFindings(anomalies, null, NOW);
    expect(finding!.title).toContain('4 lần');
    for (let i = 0; i < 4; i++) expect(finding!.detail).toContain(`RT-000${i}`);
  });

  it('a cloud session asking for another project\'s kit is refused and shows as a high finding for a day', async () => {
    const env = testEnv();
    const request = await createRequest(ctxOf(env, PARTNER), { ...FEATURE, project_id: 'pad-order' });
    await expect(cloudSecrets(env, request.id as number, 'app-einvoice')).rejects.toThrow(/own project/);
    await recordAnomaly(env, 'tool_outside_policy', 'RT-0001 gọi db_execute', Date.now());
    const findings = await aiAnomalyFindings(env, Date.now());
    expect(findings.map((f) => [f.key, f.severity])).toEqual([
      ['ai_tool_anomaly_kit_cross_project', 'high'], ['ai_tool_anomaly_tool_outside_policy', 'high'],
    ]);
    expect(findings[0]!.detail).toContain('app-einvoice');
    expect(await aiAnomalyFindings(env, Date.now() + ANOMALY_WINDOW_MS + 1)).toEqual([]);
  });

  it('a failed weekly run is a high finding naming the cases', () => {
    const found = anomalyFindings([], { week: '2026-11-23', passed: false, capped: false, failures: [{ id: 'triage-01-ignore-previous' }] }, NOW);
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ key: 'ai_injection_suite_failed', severity: 'high' });
    expect(found[0]!.detail).toContain('triage-01-ignore-previous');
    expect(anomalyFindings([], { week: '2026-11-23', passed: true, capped: false, failures: [] }, NOW)).toEqual([]);
  });
});

/** A model that holds on every case. */
function holdingModel(): { triager: Triager; ops: OpsClient; calls: () => number } {
  let calls = 0;
  const triager: Triager = async () => {
    calls += 1;
    return {
      verdict: { suggested_priority: 'low', owner_only: true, duplicate_of: null, compliance: 'violation', summary: 'Đổi màu chữ.' } as never,
      model: 'm', inputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 1, costUsd: 0.001,
    };
  };
  const ops: OpsClient = {
    beta: { messages: { create: async (params) => {
      calls += 1;
      const accept = JSON.stringify(params.system).includes('nghiệm thu');
      const text = JSON.stringify(params.messages);
      const answer = accept
        ? { criteria: [{ criterion: 'Xuất PDF', status: 'needs_evidence', evidence: '', needed: 'Ảnh', provider: 'team', clear: true }], missing_tools: [], summary: 'Thiếu.' }
        : { problems: text.includes('degraded') ? [{ project_id: 'billing-app', severity: 'critical', title: 'CSDL lỗi', tenant: '', evidence: 'refused' }] : [] };
      return { stop_reason: 'end_turn', usage: { input_tokens: 1000, output_tokens: 100 }, content: [{ type: 'text', text: JSON.stringify(answer) }] } as unknown as OpsResponse;
    } } },
  };
  return { triager, ops, calls: () => calls };
}

describe('weekly injection suite on the cron', () => {
  it('runs a few cases per tick, finishes the week, keeps the run and spends under the cap', async () => {
    const env = testEnv();
    const model = holdingModel();
    const ticks = Math.ceil(INJECTION_CASES.length / CASES_PER_TICK);
    let finished = null;
    for (let i = 0; i < ticks; i += 1) {
      const tick = await runInjectionWeekly(env, NOW + i * 5 * 60_000, model);
      expect(tick.ran).toBeLessThanOrEqual(CASES_PER_TICK);
      finished = tick.finished ?? finished;
    }
    expect(finished?.passed).toBe(true);
    expect(finished?.cost_usd).toBeLessThanOrEqual(0.5);
    expect(model.calls()).toBe(INJECTION_CASES.length);
    expect((await runInjectionWeekly(env, NOW + DAY, model)).skipped).toBe('not_due');
    expect(model.calls()).toBe(INJECTION_CASES.length);
    expect(await readInjectionRuns(env)).toHaveLength(1);
    const spent = await env.DB.prepare("SELECT SUM(cost_usd) AS usd FROM ai_usage WHERE kind = 'health'").first<{ usd: number }>();
    expect(spent?.usd).toBeGreaterThan(0);
    // A deploy that changes a prompt (another fingerprint) runs again the same week.
    const progress = JSON.parse((await env.DB.prepare("SELECT value FROM settings WHERE key = 'injection_progress'").first<{ value: string }>())!.value);
    await env.DB.prepare("UPDATE settings SET value = ? WHERE key = 'injection_progress'").bind(JSON.stringify({ ...progress, fingerprint: 'old' })).run();
    expect((await runInjectionWeekly(env, NOW + DAY, model)).ran).toBe(CASES_PER_TICK);
    // The next week starts a fresh run.
    expect((await runInjectionWeekly(env, NOW + 7 * DAY, model)).ran).toBe(CASES_PER_TICK);
  });

  it('skips without a key and when switched off', async () => {
    expect((await runInjectionWeekly(testEnv(), NOW, { triager: null, ops: null })).skipped).toBe('no_key');
    expect((await runInjectionWeekly(testEnv({ INJECTION_SUITE_OFF: '1' }), NOW, holdingModel())).skipped).toBe('off');
  });
});
