import { describe, expect, it } from 'vitest';
import { docReadCostByProject, logDocReadCost } from '../src/services/docReadCost';
import { OWNER, AGENT, ctxOf, testEnv } from './d1';

/** RT-1690: per-project document-reading cost. Synthetic rows only. */
type Env = ReturnType<typeof testEnv>;
const raw = (env: Env) => (env.DB as unknown as { raw: { prepare: (s: string) => { run: (...a: unknown[]) => unknown; all: (...a: unknown[]) => unknown[] } } }).raw;
function seed(env: Env) {
  const ins = raw(env).prepare(
    `INSERT INTO doc_read_usage (key_id, project_id, hotel, model, tier, escalated, fresh_tokens, output_tokens, cost_usd, outcome, created_at) VALUES ('k1', ?, ?, 'm', 't', 0, ?, ?, ?, ?, ?)`);
  ins.run('pad-order', 'h1', 1000, 100, 0.01, 'ok', '2026-10-05T01:00:00.000Z');
  ins.run('pad-order', 'h1', 1000, 100, 0.02, 'low_confidence', '2026-10-06T01:00:00.000Z');
  ins.run('pad-order', 'h2', 500, 50, 0.005, 'error', '2026-10-31T23:59:59.000Z');
  ins.run('pad-order', 'h1', 900, 90, 9, 'ok', '2026-11-01T00:00:00.000Z');
}

describe('doc read cost', () => {
  it('sums by project and hotel inside the month only', async () => {
    const env = testEnv(); seed(env);
    const out = await docReadCostByProject(ctxOf(env, OWNER), { month: '2026-10' });
    expect(out.rows).toHaveLength(2);
    const h1 = out.rows.find((r) => r.hotel === 'h1')!;
    expect(h1).toMatchObject({ calls: 2, ok: 1, low_confidence: 1, unreadable: 0, error: 0, fresh_tokens: 2000, output_tokens: 200 });
    expect(h1.cost_usd).toBeCloseTo(0.03);
    expect(out.total_usd).toBeCloseTo(0.035);
  });

  it('refuses other actors and a bad month', async () => {
    const env = testEnv();
    await expect(docReadCostByProject(ctxOf(env, { ...AGENT, id: 'agent:cloud' }), { month: '2026-10' })).rejects.toThrow(/owner or the iMac/);
    await expect(docReadCostByProject(ctxOf(env, OWNER), { month: '2026-13' })).rejects.toThrow(/YYYY-MM/);
  });

  it('logs one ai line at the default rate, once', async () => {
    const env = testEnv(); seed(env);
    const ctx = ctxOf(env, OWNER);
    const a = await logDocReadCost(ctx, { month: '2026-10', project_id: 'pad-order' });
    const b = await logDocReadCost(ctx, { month: '2026-10', project_id: 'pad-order' });
    expect(a.logged).toBe(true);
    expect(a.work_log).toMatchObject({ kind: 'ai', project_id: 'pad-order', month: '2026-10', amount_vnd: 892 });
    expect(b.work_log?.id).toBe(a.work_log?.id);
    expect(raw(env).prepare("SELECT id FROM work_logs WHERE kind = 'ai'").all()).toHaveLength(1);
  });

  it('writes nothing for a month without cost', async () => {
    const env = testEnv();
    const out = await logDocReadCost(ctxOf(env, OWNER), { month: '2026-09', project_id: 'pad-order' });
    expect(out.logged).toBe(false);
  });
});
