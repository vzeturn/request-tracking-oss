import { describe, expect, it } from 'vitest';
import { usageOf } from '../src/ai/usage';
import { aiMetrics, recordUsage } from '../src/services/aiusage';
import { createRequest } from '../src/services/requests';
import { getCostMonth, logWork } from '../src/services/work';
import { AGENT, FEATURE, OWNER, ctxOf, testEnv } from './d1';

describe('usageOf', () => {
  it('prices cache reads at 0.05x on Sonnet 5.5 and 1-hour writes at double', () => {
    const u = usageOf('claude-sonnet-5-5', {
      input_tokens: 100, output_tokens: 0, cache_read_input_tokens: 1000,
      cache_creation_input_tokens: 500, cache_creation: { ephemeral_1h_input_tokens: 500 },
    });
    expect(u.costUsd).toBeCloseTo(((100 + 500 * 2 + 1000 * 0.05) * 2) / 1e6, 10);
    expect(u.listCostUsd).toBeCloseTo((1600 * 2) / 1e6, 10);
    expect(u.costUsd).toBeLessThan(u.listCostUsd);
  });

  it('prices 5-minute writes at 1.25x when no 1-hour part is reported', () => {
    const u = usageOf('claude-haiku-5-5', { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 800 });
    expect(u.costUsd).toBeCloseTo((800 * 1.25 * 0.1) / 1e6, 10);
  });

  it('keeps a tenth for cache reads on other models', () => {
    const u = usageOf('claude-haiku-5-5', { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 1000 });
    expect(u.costUsd).toBeCloseTo((1000 * 0.1 * 0.1) / 1e6, 10);
  });
});

describe('ai metrics and work totals', () => {
  it('reports the hit ratio and saving per kind, to the owner only', async () => {
    const env = testEnv();
    await recordUsage(env, 'triage', usageOf('claude-opus-5-5', { input_tokens: 50, output_tokens: 100, cache_read_input_tokens: 950 }));
    const metrics = await aiMetrics(ctxOf(env, OWNER));
    expect(metrics.rows[0]?.kind).toBe('triage');
    expect(metrics.rows[0]?.hit_ratio).toBeCloseTo(0.95);
    expect(metrics.rows[0]?.saving).toBeGreaterThan(0.5);
    await expect(aiMetrics(ctxOf(env, AGENT))).rejects.toMatchObject({ status: 403 });
  });

  it('bills design at its own rate and counts only labor and design in the total', async () => {
    const env = testEnv();
    const agent = ctxOf(env, AGENT);
    const request = await createRequest(agent, FEATURE, { ownerDirect: true });
    const labor = await logWork(agent, { request_id: request.id, kind: 'labor', hours: 1, description: 'Làm phần xử lý' });
    const design = await logWork(agent, { request_id: request.id, kind: 'design', hours: 1, description: 'Thiết kế màn hình' });
    await logWork(agent, { request_id: request.id, kind: 'ai', amount_vnd: 99_000, description: 'Phí AI tháng này' });
    expect(design.amount_vnd).toBe(1_000_000);
    const month = await getCostMonth(agent, new Date().toISOString().slice(0, 7));
    expect(month.logged_total_vnd).toBe(labor.amount_vnd + design.amount_vnd);
    expect(month.reference_total_vnd).toBe(99_000);
  });
});
