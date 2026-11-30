import { spawnSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
// @ts-expect-error plain ES module without types
import { breachReport, evaluate, validateBudgets } from '../scripts/perfGateCore.mjs';
// @ts-expect-error plain ES module without types
import { loadBudgets, simulateBreach } from '../scripts/perf-gate.mjs';
import { filePerfBreach, parsePerfBreach } from '../src/services/perfBreach';
import { testEnv } from './d1';

const budgets = loadBudgets();
const ids = Object.keys(budgets.projects);

describe('perf/budgets.json', () => {
  it('covers the 13 projects with valid thresholds', () => {
    expect(ids).toHaveLength(13);
    expect(validateBudgets(budgets)).toEqual([]);
  });
  it('uses only project ids the hub knows (an unknown id could never file its RT)', () => {
    const known = new Set(['wifi-hub', 'dev-library', 'claude-code-config']);
    for (const f of readdirSync('migrations')) for (const m of readFileSync(`migrations/${f}`, 'utf8').matchAll(/^ {2}\('([a-z0-9-]+)'/gm)) known.add(m[1]);
    expect(ids.filter((id) => !known.has(id))).toEqual([]);
  });
  it('rejects a missing, zero or non-numeric threshold', () => {
    expect(validateBudgets({ projects: { a: { repo: 'x/y', p95_ms: 0, bundle_gz_kb: null, slow_query_ms: null } } })).toHaveLength(1);
    expect(validateBudgets({ projects: { a: { repo: 'x/y', p95_ms: 5, bundle_gz_kb: '9', slow_query_ms: null } } })).toHaveLength(1);
    expect(validateBudgets({ projects: { a: { repo: 'x/y', p95_ms: 5 } } })).toHaveLength(2);
  });
});

describe('evaluate', () => {
  const budget = { p95_ms: 800, bundle_gz_kb: 240, slow_query_ms: null };
  it('passes within budget and ignores null metrics', () => {
    expect(evaluate(budget, { p95_ms: 800, bundle_gz_kb: 100, slow_query_ms: 99999 })).toEqual([]);
  });
  it('blocks an over-budget metric and a missing measurement', () => {
    expect(evaluate(budget, { p95_ms: 801, bundle_gz_kb: 100 })).toHaveLength(1);
    expect(evaluate(budget, { p95_ms: 100 })).toMatchObject([{ metric: 'bundle_gz_kb', value: null }]);
  });
  it('a simulated breach is blocked for every project', () => {
    for (const id of ids) {
      const b = budgets.projects[id];
      expect(evaluate(b, simulateBreach(b)).length, id).toBeGreaterThan(0);
    }
  });
});

describe('perf-gate CLI', () => {
  const run = (...args: string[]) => spawnSync('node', ['scripts/perf-gate.mjs', ...args], { encoding: 'utf8' });
  it('checks the config', () => expect(run('--check-config').status).toBe(0));
  it('exits 1 on a simulated violation and 0 within budget', () => {
    expect(run('--simulate-breach', 'sea-pms').status).toBe(1);
    expect(run('--project', 'sea-pms', '--measure', 'test/fixtures/perf-ok.json').status).toBe(0);
  });
});

describe('perf breach RT', () => {
  const body = breachReport('pad-order', 'abc123', [{ reason: 'p95 latency 1200 ms is over the budget of 800 ms' }]);
  it('rejects a report without breaches', () => expect(() => parsePerfBreach({ project_id: 'pad-order', breaches: [] })).toThrow());
  it('files one RT and reuses it for the same version', async () => {
    const env = testEnv();
    const first = await filePerfBreach(env, body);
    expect(first.reused).toBe(false);
    expect(await filePerfBreach(env, body)).toMatchObject({ reused: true, request: first.request });
  });
});
