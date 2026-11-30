import { describe, expect, it } from 'vitest';
import { needsRiskyWindow, watchPlan } from '../scripts/watchPlan.mjs';
import { DEFAULT_SLO, runCanary } from '../scripts/canaryCore.mjs';

function harness(samples: Array<{ ok: boolean; ms: number }>) {
  let t = 0;
  let i = 0;
  const rolled: unknown[] = [];
  return {
    rolled,
    args: {
      probe: async () => samples[Math.min(i++, samples.length - 1)],
      sleep: async (ms: number) => { t += ms; },
      now: () => t,
      rollback: async (r: unknown) => { rolled.push(r); return 'prev'; },
      report: async () => undefined,
      slo: DEFAULT_SLO,
    },
  };
}
const good = (n: number) => Array.from({ length: n }, () => ({ ok: true, ms: 100 }));

describe('watchPlan', () => {
  it('gives light the short windows and risky today\'s values', () => {
    expect(watchPlan('light')).toMatchObject({ gradualSeconds: 90, postMinutes: 3, earlyStopSamples: 20 });
    expect(watchPlan('risky')).toMatchObject({ gradualSeconds: 300, postMinutes: 15, earlyStopSamples: null });
    expect(watchPlan('standard')).toEqual(watchPlan('light'));
    expect(watchPlan('anything else').postMinutes).toBe(15);
  });
});

describe('runCanary early stop', () => {
  it('stops early once 20 warm samples are healthy', async () => {
    const h = harness(good(100));
    const res = await runCanary({ ...h.args, minutes: 3, intervalSeconds: 3, earlyStopSamples: 20 });
    expect(res).toMatchObject({ outcome: 'healthy', earlyStopped: true });
    expect(res.samples).toBe(21);
  });
  it('does not stop early without the option, and reports earlyStopped false', async () => {
    const h = harness(good(100));
    const res = await runCanary({ ...h.args, minutes: 1, intervalSeconds: 3 });
    expect(res.earlyStopped).toBe(false);
  });
  it('flags a thin light window as needing the risky window', async () => {
    const h = harness(good(100));
    const res = await runCanary({ ...h.args, minutes: 1, intervalSeconds: 10, earlyStopSamples: 20 });
    expect(res.earlyStopped).toBe(false);
    expect(needsRiskyWindow(res, watchPlan('light'))).toBe(true);
    expect(needsRiskyWindow(res, watchPlan('risky'))).toBe(false);
  });
  it('still rolls back on an unhealthy sample before any early stop', async () => {
    const bad = { ok: false, ms: 0 };
    const h = harness([...good(3), bad, bad, bad]);
    const res = await runCanary({ ...h.args, minutes: 3, intervalSeconds: 3, earlyStopSamples: 20 });
    expect(res.outcome).toBe('rolled_back');
    expect(h.rolled).toHaveLength(1);
  });
});
