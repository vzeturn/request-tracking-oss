import { describe, expect, it } from 'vitest';
import { candidates } from '../src/services/cloudDispatch';
import { createRequest } from '../src/services/requests';
import {
  consume, MIN_PROBES, percentile95, reconcileBlocks, runSloProbes, simulateBreach, sloReport, weekStart, recordLogSample,
  DEFAULT_TARGETS,
} from '../src/services/projectSlo';
import { FEATURE, OWNER, PARTNER, ctxOf, testEnv, approveIfPending } from './d1';

// Wednesday 2026-11-25 12:00 UTC; its week starts Monday 2026-11-23.
const NOW = Date.UTC(2026, 10, 25, 12, 0, 0);
const sample = (ok: number, latency_ms: number | null = 200) => ({ source: 'probe', ok, latency_ms, lines: 0, errors: 0 });

async function setup() {
  const env = testEnv();
  await env.DB.prepare("UPDATE projects SET github = 'example-org/acme-pad-order' WHERE id = 'pad-order'").run();
  return env;
}
const insertProbes = async (env: ReturnType<typeof testEnv>, project: string, ok: number, bad: number, at = NOW) => {
  for (let i = 0; i < ok + bad; i++) {
    await env.DB.prepare("INSERT INTO slo_samples (project_id, ts, source, ok, latency_ms) VALUES (?, ?, 'probe', ?, ?)")
      .bind(project, new Date(at - i * 60_000).toISOString(), i < ok ? 1 : 0, i < ok ? 200 : null).run();
  }
};
async function featureRequest(env: ReturnType<typeof testEnv>, type: string) {
  const r = await createRequest(ctxOf(env, PARTNER), { ...FEATURE, type, ...(type === 'bug' ? { severity: 'major' } : {}), title: `Việc ${type} để thử SLO` });
  await approveIfPending(ctxOf(env, OWNER), r.id);
  return r.id;
}

describe('slo maths', () => {
  it('starts the budget week on Monday 00:00 UTC', () => {
    expect(new Date(weekStart(NOW)).toISOString()).toBe('2026-11-23T00:00:00.000Z');
    expect(new Date(weekStart(Date.UTC(2026, 10, 22, 23, 59))).toISOString()).toBe('2026-11-16T00:00:00.000Z'); // Sunday
  });
  it('takes the nearest-rank p95', () => {
    expect(percentile95([])).toBeNull();
    expect(percentile95(Array.from({ length: 100 }, (_, i) => i + 1))).toBe(95);
  });
  it('spends nothing on too few probes, and the whole budget at 0.5 % bad', () => {
    expect(consume(Array.from({ length: MIN_PROBES - 1 }, () => sample(0)), DEFAULT_TARGETS).max).toBe(0);
    const bad = consume([...Array.from({ length: 199 }, () => sample(1)), sample(0)], DEFAULT_TARGETS); // 1 in 200
    expect(bad.availability).toBeCloseTo(1, 5);
  });
  it('counts slow probes against the latency budget (5 % allowed)', () => {
    const slow = [...Array.from({ length: 90 }, () => sample(1, 100)), ...Array.from({ length: 10 }, () => sample(1, 5000))];
    expect(consume(slow, DEFAULT_TARGETS).latency).toBeCloseTo(2, 5);
  });
  it('prefers log lines for the error rate once there are enough of them', async () => {
    const env = await setup();
    await recordLogSample(env, 'pad-order', NOW, Array.from({ length: 50 }, (_, i) => ({ timestamp: '', level: i < 5 ? 'error' : 'info', message: 'x' })));
    await insertProbes(env, 'pad-order', 20, 0);
    const row = (await sloReport(env, NOW, 'pad-order')).rows[0]!;
    expect(row.d7.error_source).toBe('logs');
    expect(row.d7.error_rate).toBeCloseTo(0.1, 5);
  });
});

describe('probe round and report', () => {
  it('stores a sample per probe URL and reports every active project with its 7-day figures', async () => {
    const env = await setup();
    await env.DB.prepare("INSERT INTO synthetic_probes (project_id, url, expect_status, interval_minutes, active, created_at, updated_at) VALUES ('pad-order', 'https://pda.example.com/health', 200, 5, 1, 'x', 'x')").run();
    const stored = await runSloProbes(env, NOW, async () => new Response('ok', { status: 200 }));
    expect(stored).toBeGreaterThanOrEqual(1);
    const report = await sloReport(env, NOW);
    const active = await env.DB.prepare('SELECT COUNT(*) AS n FROM projects WHERE active = 1').first<{ n: number }>();
    expect(report.rows).toHaveLength(active!.n);
    expect(report.rows.every((r) => r.targets.availability === 0.995)).toBe(true);
    expect(report.rows.find((r) => r.project_id === 'pad-order')!.d7).toMatchObject({ probes: 1, availability: 1 });
  });
  it('counts a refused or wrong-status probe as down', async () => {
    const env = await setup();
    await env.DB.prepare("INSERT INTO synthetic_probes (project_id, url, expect_status, interval_minutes, active, created_at, updated_at) VALUES ('pad-order', 'https://pda.example.com/health', 200, 5, 1, 'x', 'x')").run();
    await runSloProbes(env, NOW, async () => new Response('no', { status: 503 }));
    await runSloProbes(env, NOW + 1, async () => { throw new Error('down'); });
    expect((await sloReport(env, NOW + 2, 'pad-order')).rows[0]!.d7).toMatchObject({ probes: 2, availability: 0 });
  });
});

describe('budget hold', () => {
  it('holds approved feature work of a spent project, files one reliability bug, and lets bugs through', async () => {
    const env = await setup();
    const feature = await featureRequest(env, 'feature');
    const bug = await featureRequest(env, 'bug');
    await insertProbes(env, 'pad-order', 150, 50); // 25 % bad: far past 0.5 %
    const first = await reconcileBlocks(env, NOW);
    expect(first.held).toContain('pad-order');
    expect(first.filed).toHaveLength(1);
    const ids = (await candidates(env, NOW)).map((c) => c.id);
    expect(ids).not.toContain(feature);
    expect(ids).toContain(bug);
    const again = await reconcileBlocks(env, NOW + 300_000);
    expect(again.held).toEqual([]); // already held: no second request
    const filed = await env.DB.prepare("SELECT COUNT(*) AS n FROM requests WHERE origin_key LIKE 'slo:pad-order:%'").first<{ n: number }>();
    expect(filed!.n).toBe(1);
  });
  it('lifts the hold in a new week when the project is healthy again', async () => {
    const env = await setup();
    const feature = await featureRequest(env, 'feature');
    await insertProbes(env, 'pad-order', 150, 50);
    await reconcileBlocks(env, NOW);
    expect((await candidates(env, NOW)).map((c) => c.id)).not.toContain(feature);
    const nextWeek = NOW + 7 * 86_400_000;
    await insertProbes(env, 'pad-order', 40, 0, nextWeek);
    const result = await reconcileBlocks(env, nextWeek);
    expect(result.lifted).toContain('pad-order');
    expect((await candidates(env, nextWeek)).map((c) => c.id)).toContain(feature);
  });
  it('does not hold a project that stays within budget', async () => {
    const env = await setup();
    await insertProbes(env, 'pad-order', 300, 1); // 0.33 % bad: two thirds of the budget
    expect((await reconcileBlocks(env, NOW)).held).toEqual([]);
    expect((await sloReport(env, NOW, 'pad-order')).rows[0]!.state).toBe('warn');
  });
});

describe('simulated breach', () => {
  it('turns the budget to spent, holds feature work, and leaves no trace', async () => {
    const env = await setup();
    await featureRequest(env, 'feature');
    await insertProbes(env, 'pad-order', 100, 0);
    const sim = await simulateBreach(ctxOf(env, OWNER), 'pad-order', NOW);
    expect(sim.before.state).toBe('ok');
    expect(sim.after.state).toBe('exhausted');
    expect(sim.blocked).toBe(true);
    expect(sim.held_requests).toBe(1);
    const left = await env.DB.prepare('SELECT (SELECT COUNT(*) FROM slo_samples WHERE simulated = 1) AS s, (SELECT COUNT(*) FROM slo_blocks) AS b').first<{ s: number; b: number }>();
    expect(left).toEqual({ s: 0, b: 0 });
    expect((await sloReport(env, NOW, 'pad-order')).rows[0]!.state).toBe('ok');
  });
  it('refuses a partner and an unknown project', async () => {
    const env = await setup();
    await expect(simulateBreach(ctxOf(env, PARTNER), 'pad-order', NOW)).rejects.toThrow();
    await expect(simulateBreach(ctxOf(env, OWNER), 'nope', NOW)).rejects.toThrow();
  });
});
