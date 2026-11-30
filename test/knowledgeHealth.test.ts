import { describe, expect, it } from 'vitest';
import { newKnowledgeFindings, probeKnowledge, SNAPSHOT_LAG_MS, SUMMARY_STALE_MS } from '../src/services/knowledgeHealth';
import { testEnv } from './d1';

const NOW = Date.parse('2026-11-20T16:00:00Z');
const iso = (ms: number) => new Date(ms).toISOString();

describe('project knowledge self-check (RT-0376)', () => {
  it('reports empty, old and out-of-step knowledge, and nothing for fresh knowledge', () => {
    const found = probeKnowledge([
      { id: 'fresh', summary_chars: 800, summary_at: iso(NOW - 3600_000), snapshot_at: iso(NOW - 1800_000) },
      { id: 'empty', summary_chars: 0, summary_at: null, snapshot_at: iso(NOW) },
      { id: 'old', summary_chars: 500, summary_at: iso(NOW - SUMMARY_STALE_MS - 1), snapshot_at: iso(NOW) },
      { id: 'lagging', summary_chars: 500, summary_at: iso(NOW - 3600_000), snapshot_at: iso(NOW - 3600_000 - SNAPSHOT_LAG_MS - 1) },
      { id: 'no-snapshot', summary_chars: 500, summary_at: iso(NOW - 3600_000), snapshot_at: null },
    ], NOW);
    expect(found.map((f) => f.key)).toEqual(['knowledge_stale:empty', 'knowledge_stale:old', 'knowledge_stale:lagging', 'knowledge_stale:no-snapshot']);
    expect(found.every((f) => f.severity === 'low' && !f.fixed)).toBe(true);
  });

  it('tolerates a snapshot slightly older than a summary written the same day', () => {
    expect(probeKnowledge([{ id: 'p', summary_chars: 10, summary_at: iso(NOW), snapshot_at: iso(NOW - SNAPSHOT_LAG_MS + 1000) }], NOW)).toEqual([]);
  });

  it('says the date is unknown when a summary has no update time', () => {
    const [found] = probeKnowledge([{ id: 'p', summary_chars: 10, summary_at: null, snapshot_at: iso(NOW) }], NOW);
    expect(found?.detail).toBe('Không rõ ngày cập nhật tóm tắt.');
  });

  it('reports a stale project once, until it is fresh and goes stale again', async () => {
    const env = testEnv();
    const a = { key: 'knowledge_stale:a', severity: 'low' as const, title: 'a', detail: 'd', fixed: false };
    const b = { ...a, key: 'knowledge_stale:b' };
    expect((await newKnowledgeFindings(env, [a], iso(NOW))).map((f) => f.key)).toEqual(['knowledge_stale:a']);
    expect(await newKnowledgeFindings(env, [a], iso(NOW + 1))).toEqual([]);
    expect((await newKnowledgeFindings(env, [a, b], iso(NOW + 2))).map((f) => f.key)).toEqual(['knowledge_stale:b']);
    await newKnowledgeFindings(env, [], iso(NOW + 3));
    expect((await newKnowledgeFindings(env, [a], iso(NOW + 4))).map((f) => f.key)).toEqual(['knowledge_stale:a']);
  });
});
