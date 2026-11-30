import { describe, expect, it } from 'vitest';
// @ts-expect-error plain ES module without types
import { DEFAULT_SLO, currentFlyVersion, evaluateSlo, pickFlyPrevious, pickWorkerPrevious, runCanary } from '../scripts/canaryCore.mjs';
import { fileCanaryIncident, parseCanaryReport } from '../src/services/canaryIncident';
import { testEnv } from './d1';

const ok = { ok: true, ms: 100 };
const down = { ok: false, ms: 0 };

describe('evaluateSlo', () => {
  it('stays healthy with good samples and with one blip', () => {
    expect(evaluateSlo([ok, ok, ok, ok, ok, ok, ok, ok, ok, ok], DEFAULT_SLO).verdict).toBe('healthy');
    expect(evaluateSlo([ok, down, ok], DEFAULT_SLO).verdict).toBe('healthy');
  });
  it('breaches on consecutive failures', () => {
    expect(evaluateSlo([ok, down, down, down], DEFAULT_SLO).verdict).toBe('breach');
  });
  it('breaches on error ratio only after min_samples', () => {
    expect(evaluateSlo([down, ok, ok, ok, ok], DEFAULT_SLO).verdict).toBe('healthy');
    expect(evaluateSlo([ok, down, ok, ok, ok, ok, ok, ok, ok, ok, ok, ok, ok, ok, ok, ok, ok, ok, ok, ok], DEFAULT_SLO).verdict).toBe('healthy');
    expect(evaluateSlo([down, ok, down, ok, ok, ok, ok, down, ok, ok], DEFAULT_SLO).verdict).toBe('breach');
  });
  it('breaches on p95 latency and can switch it off', () => {
    const slow = Array.from({ length: 21 }, () => ({ ok: true, ms: 5000 }));
    expect(evaluateSlo(slow, DEFAULT_SLO).reasons[0]).toContain('p95');
    expect(evaluateSlo(slow, { ...DEFAULT_SLO, p95_ms: 0 }).verdict).toBe('healthy');
  });
  it('does not roll back on two slow blips among fast samples (RT-1313)', () => {
    const fast = Array.from({ length: 19 }, () => ({ ok: true, ms: 600 }));
    const blips = [{ ok: true, ms: 400 }, ...fast, { ok: true, ms: 5050 }, { ok: true, ms: 4551 }];
    expect(evaluateSlo(blips, DEFAULT_SLO).verdict).toBe('healthy');
    expect(evaluateSlo([...blips, { ok: true, ms: 4800 }], DEFAULT_SLO).reasons[0]).toContain('p95');
  });
  it('ignores a cold first sample and a p95 over too few samples (RT-1230)', () => {
    const cold = [{ ok: true, ms: 3600 }, ...Array.from({ length: 9 }, () => ({ ok: true, ms: 400 }))];
    expect(evaluateSlo(cold, DEFAULT_SLO).verdict).toBe('healthy');
    const few = Array.from({ length: 10 }, () => ({ ok: true, ms: 5000 }));
    expect(evaluateSlo(few, DEFAULT_SLO).verdict).toBe('healthy');
  });
});

describe('previous release pickers', () => {
  const dep = (created_on: string, ...ids: string[]) => ({ created_on, versions: ids.map((version_id) => ({ version_id, percentage: 100 / ids.length })) });
  // A deployed, B deployed (bad), rolled back to A, C deployed (bad): the target for C must be A, not B.
  const versions = [dep('2026-11-23T12:00:00Z', 'a'), dep('2026-11-24T12:00:00Z', 'b'), dep('2026-11-24T13:00:00Z', 'a'), dep('2026-11-25T12:00:00Z', 'c')];
  it('picks the version of the deployment before the current one, skipping rolled-back history', () => {
    expect(pickWorkerPrevious(versions, 'c')).toBe('a');
    expect(pickWorkerPrevious(versions, 'b')).toBe('a');
    expect(pickWorkerPrevious([dep('2026-11-23T12:00:00Z', 'a')], 'a')).toBeNull();
    expect(pickWorkerPrevious(versions, 'zzz')).toBeNull();
  });
  it('picks the newest complete Fly release below the current with an image', () => {
    const releases = [
      { Version: 7, Status: 'complete', ImageRef: 'img:7' }, { Version: 6, Status: 'failed', ImageRef: 'img:6' },
      { Version: 5, Status: 'complete', ImageRef: 'img:5' }, { Version: 4, Status: 'complete', ImageRef: '' },
    ];
    expect(currentFlyVersion(releases)).toBe(7);
    expect(pickFlyPrevious(releases, 7)).toEqual({ version: 5, image: 'img:5' });
    expect(pickFlyPrevious(releases, 4)).toBeNull();
  });
});

describe('runCanary', () => {
  const harness = (samples: Array<{ ok: boolean; ms: number }>, rollbackFails = false) => {
    let t = 0;
    const events: Array<Record<string, unknown>> = [];
    let rollbacks = 0;
    let i = 0;
    return {
      events, rollbacks: () => rollbacks,
      run: () => runCanary({
        probe: async () => samples[Math.min(i++, samples.length - 1)], sleep: async (ms: number) => { t += ms; }, now: () => t,
        rollback: async () => { rollbacks += 1; if (rollbackFails) throw new Error('boom'); return 'prev'; },
        report: async (e: Record<string, unknown>) => { events.push(e); }, minutes: 15, intervalSeconds: 30,
      }),
    };
  };
  it('a bad deploy is rolled back and reported once', async () => {
    const h = harness([ok, ok, down, down, down]);
    const result = await h.run();
    expect(result.outcome).toBe('rolled_back');
    expect(h.rollbacks()).toBe(1);
    expect(h.events).toHaveLength(1);
    expect(h.events[0]).toMatchObject({ rolled_back: true, rolled_back_to: 'prev' });
  });
  it('a healthy deploy runs the whole 15 minute window without a rollback', async () => {
    const h = harness([ok]);
    const result = await h.run();
    expect(result).toMatchObject({ outcome: 'healthy', samples: 31 });
    expect(h.rollbacks()).toBe(0);
    expect(h.events).toHaveLength(0);
  });
  it('flags reported=false when the hub report fails (e.g. no ingest token), so no RT is claimed', async () => {
    const result = await runCanary({
      probe: async () => ({ ok: false, ms: 1 }), sleep: async () => {}, now: () => 0, rollback: async () => 'prev',
      report: async () => { throw new Error('RT_INGEST_TOKEN not set'); },
    });
    expect(result).toMatchObject({ outcome: 'rolled_back', reported: false });
  });
  it('a failed rollback is reported as such and throws', async () => {
    const h = harness([down], true);
    await expect(h.run()).rejects.toThrow('rollback failed');
    expect(h.events[0]).toMatchObject({ rolled_back: false });
  });
});

describe('canary incident report', () => {
  const body = { project_id: 'pad-order', target: 'worker', from: 'v-bad', to: 'v-good', rolled_back: true, rolled_back_to: 'v-good', reasons: ['3 lần thất bại'], samples: 4, url: 'https://rt.example/healthz' };
  it('rejects a report without reasons or target', () => {
    expect(() => parseCanaryReport({ ...body, reasons: [] })).toThrow();
    expect(() => parseCanaryReport({ ...body, target: 'x' })).toThrow();
  });
  it('files one incident and reuses it for the same bad version', async () => {
    const env = testEnv();
    const first = await fileCanaryIncident(env, body);
    expect(first.reused).toBe(false);
    const again = await fileCanaryIncident(env, body);
    expect(again).toMatchObject({ reused: true, request: first.request });
  });
});
