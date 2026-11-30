import { describe, expect, it } from 'vitest';
import { DESIGN_KNOWLEDGE, knowledgeDigest, staleKnowledge } from '../src/platform/designKnowledge';
import { INDUSTRY_BENCHMARKS, benchmarksFor } from '../src/platform/industryBenchmarks';
import { DOMAINS } from '../src/services/demoCrawl';
import { DEFAULTS } from '../src/services/demoGrowthConfig';
import { INDUSTRY_FEATURES } from '../src/services/industryChecklist';

const DEMO_DOMAINS = DOMAINS.filter((d) => d !== 'other');

describe('industry benchmarks (RT-1407 slice 3)', () => {
  it('names 3-5 leaders per demo domain, each with an https source, in the design knowledge catalogue', () => {
    for (const domain of DEMO_DOMAINS) {
      const leaders = INDUSTRY_BENCHMARKS.filter((b) => b.domain === domain);
      expect(leaders.length, domain).toBeGreaterThanOrEqual(3);
      expect(leaders.length, domain).toBeLessThanOrEqual(5);
    }
    for (const b of INDUSTRY_BENCHMARKS) {
      expect(b.area).toBe('industry');
      expect(b.source).toMatch(/^https:\/\//);
      expect(b.verified_at).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(b.review_days).toBe(DEFAULTS.benchmark_review_days);
      expect(DESIGN_KNOWLEDGE).toContain(b);
    }
    expect(knowledgeDigest()).toContain('[mews-pms] (hotel_pms) Mews PMS');
  });

  it('links only to checklist features of its own domain and covers every checklist feature', () => {
    for (const domain of DEMO_DOMAINS) {
      const ids = INDUSTRY_FEATURES[domain].map((f) => f.id);
      const leaders = INDUSTRY_BENCHMARKS.filter((b) => b.domain === domain);
      for (const b of leaders) for (const f of b.features ?? []) expect(ids, `${b.id} -> ${f}`).toContain(f);
      for (const id of ids) expect(leaders.some((b) => b.features?.includes(id)), `${domain}.${id} has no leader`).toBe(true);
    }
  });

  it('quotes the leaders covering the most missing features first, capped', () => {
    const refs = benchmarksFor('hotel_pms', ['night_audit', 'arrivals', 'cash_bank'], 2);
    expect(refs).toHaveLength(2);
    expect(refs[0].covers.length).toBeGreaterThanOrEqual(refs[1].covers.length);
    expect(refs.map((r) => r.id)).toEqual(['opera-cloud', 'mews-pms']);
    expect(refs[0].covers).toEqual(['arrivals', 'night_audit']);
    expect(benchmarksFor('fnb_spa_pos', ['cash_drawer'])).toEqual([expect.objectContaining({ id: 'square-pos', covers: ['cash_drawer'] })]);
    expect(benchmarksFor('online_checkin').map((r) => r.id)).toEqual(['canary', 'chekin', 'mews-guest']);
    expect(benchmarksFor('online_checkin', ['not_a_feature'])).toEqual([]);
    expect(benchmarksFor('other', ['booking'])).toEqual([]);
  });

  it('falls due for review after demo_growth.benchmark_review_days', () => {
    const at = (days: number) => new Date(Date.parse(INDUSTRY_BENCHMARKS[0].verified_at) + days * 86_400_000);
    const industryStale = (now: Date, opts = {}) => staleKnowledge(now, opts).filter((k) => INDUSTRY_BENCHMARKS.some((b) => b.id === k.id));
    expect(industryStale(at(DEFAULTS.benchmark_review_days - 1))).toEqual([]);
    expect(industryStale(at(DEFAULTS.benchmark_review_days)).length).toBe(INDUSTRY_BENCHMARKS.length);
    expect(industryStale(at(31), { industryReviewDays: 30 }).length).toBe(INDUSTRY_BENCHMARKS.length);
    expect(industryStale(at(31), { industryReviewDays: 30 })[0].reason).toContain('quá hạn rà soát');
    // the setting moves only the industry entries
    expect(staleKnowledge(at(31), { industryReviewDays: 30 }).length).toBe(INDUSTRY_BENCHMARKS.length + staleKnowledge(at(31)).length);
  });
});
