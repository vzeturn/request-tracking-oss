import { describe, expect, it } from 'vitest';
import { preflight, runParallel } from '../scripts/parallel.mjs';

describe('runParallel', () => {
  it('awaits every task even when one fails, and records timings', async () => {
    let finished = false;
    const res = await runParallel({
      fast: async () => ({ ok: false, detail: 'boom' }),
      slow: async () => { await new Promise((r) => setTimeout(r, 30)); finished = true; return { ok: true }; },
      throws: async () => { throw new Error('crash'); },
    });
    expect(finished).toBe(true);
    expect(res.ok).toBe(false);
    expect(res.results.slow.ok).toBe(true);
    expect(res.results.fast.detail).toBe('boom');
    expect(res.results.throws.detail).toBe('crash');
    expect(typeof res.results.slow.ms).toBe('number');
  });
  it('is ok when all pass', async () => {
    expect((await runParallel({ a: async () => ({ ok: true }) })).ok).toBe(true);
  });
});

describe('preflight', () => {
  it('lists both missing items', () => {
    expect(preflight({}, () => false, () => false)).toHaveLength(2);
  });
  it('accepts the token from env or the secrets file and a present binary', () => {
    expect(preflight({ RT_INGEST_TOKEN: 't' }, () => true, () => false)).toEqual([]);
    expect(preflight({}, () => true, () => true)).toEqual([]);
  });
});
