import { describe, expect, it } from 'vitest';
import type { Actor, Env } from '../src/env';
import { TOOLS } from '../src/mcp/tools';
import { embedBatches, embeddingUsage } from '../src/services/embeddings';
import { searchRequests } from '../src/services/requestSearch';
import { similarRequests } from '../src/services/requestSimilar';
import { syncRequestVectors, vectorStatus } from '../src/services/requestVectors';
import { createRequest } from '../src/services/requests';
import { FEATURE, OWNER, PARTNER, ctxOf, testEnv } from './d1';

// RT-1688 slices 2 and 5: the vector ranker, the index sync and the embedding cost, over hand fakes of Workers AI and
// Vectorize. The fake model knows three concepts; a text's vector says how often each one is named.
const SR_PARTNER: Actor = { kind: 'partner', id: 'chi@sr.vn', name: 'Chi (SR)', source: 'web', org: 'sr' };
const CONCEPTS = [
  ['in', 'phieu', 'bep', 'printer', 'ticket', 'kitchen'],
  ['hoa', 'don', 'invoice', 'vat'],
  ['dang', 'nhap', 'login', 'password'],
];
const fold = (text: string) => text.normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/đ/gi, 'd').toLowerCase();
const vectorOf = (text: string): number[] => {
  const words = fold(text).split(/[^a-z0-9]+/);
  const counts = CONCEPTS.map((names) => words.filter((w) => names.includes(w)).length);
  // A text about none of the concepts points its own way, so it is close to nothing.
  return counts.some(Boolean) ? [...counts, 0] : [0, 0, 0, 1];
};
const cosine = (a: number[], b: number[]) => {
  const dot = a.reduce((sum, x, i) => sum + x * b[i]!, 0);
  return dot / (Math.hypot(...a) * Math.hypot(...b) || 1);
};

function fakes(opts: { leaky?: boolean; broken?: boolean } = {}) {
  const calls: string[][] = [];
  const filters: Array<Record<string, unknown> | undefined> = [];
  const store = new Map<string, { values: number[]; metadata: Record<string, string> }>();
  const AI = {
    run: async (_model: string, input: Record<string, unknown>) => {
      if (opts.broken) throw new Error('model down');
      const texts = input.text as string[];
      calls.push(texts);
      return { data: texts.map(vectorOf) };
    },
  };
  const REQUEST_VECTORS = {
    upsert: async (items: Array<{ id: string; values: number[]; metadata?: Record<string, string> }>) => {
      for (const item of items) store.set(item.id, { values: item.values, metadata: item.metadata ?? {} });
    },
    query: async (vector: number[], options: { topK?: number; filter?: Record<string, unknown> }) => {
      filters.push(options.filter);
      const kept = [...store.entries()].filter(([, v]) => opts.leaky || Object.entries(options.filter ?? {}).every(([k, want]) => v.metadata[k] === want));
      return { matches: kept.map(([id, v]) => ({ id, score: cosine(vector, v.values) })).sort((a, b) => b.score - a.score).slice(0, options.topK ?? 5) };
    },
    deleteByIds: async (ids: string[]) => { for (const id of ids) store.delete(id); },
  };
  return { AI, REQUEST_VECTORS, calls, filters, store };
}

const BLANK = { business_reason: '', expected_behavior: '', acceptance_criteria: '', description: 'Chi tiết sẽ bổ sung sau khi khảo sát xong.' };
const make = async (env: Env, actor: Actor, title: string, project_id = 'pad-order') =>
  (await createRequest(ctxOf(env, actor), { ...FEATURE, ...BLANK, project_id, title })).id;

async function world(opts: Parameters<typeof fakes>[0] = {}) {
  const f = fakes(opts);
  const env = testEnv({ AI: f.AI, REQUEST_VECTORS: f.REQUEST_VECTORS } as Partial<Env>);
  const ids = {
    printer: await make(env, PARTNER, 'Máy in bếp không in được phiếu'),
    invoice: await make(env, PARTNER, 'Xuất hoá đơn điện tử cho khách đoàn'),
    other: await make(env, OWNER, 'Phiếu bếp ra chậm ở kho', 'site-backup'),
  };
  return { ...f, env, ids };
}
const setting = (env: Env, key: string, value: string) =>
  env.DB.prepare('INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)').bind(key, value, '2026-01-01T00:00:00Z').run();

describe('syncRequestVectors', () => {
  it('embeds new requests once, skips unchanged text, re-embeds changed text and drops orphans', async () => {
    const w = await world();
    expect(await vectorStatus(w.env)).toMatchObject({ semantic: 'on', indexed: 0, pending: 3 });
    expect(await syncRequestVectors(w.env)).toEqual({ state: 'ok', embedded: 3, unchanged: 0, removed: 0, pending: 0 });
    expect(w.store.get(String(w.ids.other))!.metadata).toEqual({ project_id: 'site-backup', org: 'sr' });
    expect(await syncRequestVectors(w.env)).toMatchObject({ embedded: 0, unchanged: 0 });
    expect(w.calls).toHaveLength(1);

    // A status move touches updated_at only: looked at, not embedded again.
    await w.env.DB.prepare("UPDATE requests SET updated_at = '2027-01-01T00:00:00.000Z' WHERE id = ?").bind(w.ids.printer).run();
    expect(await syncRequestVectors(w.env)).toMatchObject({ embedded: 0, unchanged: 1, pending: 0 });
    expect(w.calls).toHaveLength(1);

    await w.env.DB.prepare("UPDATE requests SET title = 'Không đăng nhập được', updated_at = '2027-01-02T00:00:00.000Z' WHERE id = ?").bind(w.ids.printer).run();
    expect(await syncRequestVectors(w.env)).toMatchObject({ embedded: 1, unchanged: 0 });
    expect(w.store.get(String(w.ids.printer))!.values[2]).toBeGreaterThan(0);

    await w.env.DB.prepare("INSERT INTO request_embeddings (request_id, content_hash, model, source_updated_at, embedded_at) VALUES (99999, 'x', 'm', 't', 't')").run();
    await w.REQUEST_VECTORS.upsert([{ id: '99999', values: [1, 0, 0, 0] }]);
    expect(await syncRequestVectors(w.env)).toMatchObject({ removed: 1 });
    expect(w.store.has('99999')).toBe(false);
    expect(await vectorStatus(w.env)).toMatchObject({ indexed: 3, pending: 0 });
  });

  it('works in batches and is off without the bindings', async () => {
    const w = await world();
    expect(await syncRequestVectors(w.env, 2)).toMatchObject({ embedded: 2, pending: 1 });
    expect(await syncRequestVectors(w.env, 2)).toMatchObject({ embedded: 1, pending: 0 });
    const plain = testEnv();
    expect(await syncRequestVectors(plain)).toMatchObject({ state: 'off', embedded: 0 });
    expect(await vectorStatus(plain)).toMatchObject({ semantic: 'off' });
  });
});

describe('searchRequests by meaning', () => {
  it('finds a request that shares no word with the query', async () => {
    const w = await world();
    await syncRequestVectors(w.env);
    const hits = await searchRequests(ctxOf(w.env, OWNER), 'kitchen ticket printer');
    expect(hits.map((h) => h.id).sort()).toEqual([w.ids.printer, w.ids.other].sort());
    expect((await searchRequests(ctxOf(w.env, OWNER), 'vat invoice')).map((h) => h.id)).toEqual([w.ids.invoice]);
    expect(await searchRequests(ctxOf(w.env, OWNER), 'weather tomorrow')).toEqual([]);
  });

  it('fuses the keyword hits with the related ones', async () => {
    const w = await world();
    await syncRequestVectors(w.env);
    // "khách đoàn" matches the invoice request by words; "printer" is related to the two kitchen requests.
    const hits = await searchRequests(ctxOf(w.env, OWNER), 'printer đoàn', { mode: 'any' });
    expect(hits.map((h) => h.id).sort()).toEqual([w.ids.printer, w.ids.invoice, w.ids.other].sort());
  });

  it('asks the index for the partner\'s organisation only, and the SQL scope holds even if the index leaks', async () => {
    const w = await world();
    await syncRequestVectors(w.env);
    expect((await searchRequests(ctxOf(w.env, PARTNER), 'kitchen ticket')).map((h) => h.id)).toEqual([w.ids.printer]);
    expect(w.filters.at(-1)).toEqual({ org: 'acme' });
    expect((await searchRequests(ctxOf(w.env, SR_PARTNER), 'kitchen ticket', { project: 'site-backup' })).map((h) => h.id)).toEqual([w.ids.other]);
    expect(w.filters.at(-1)).toEqual({ org: 'sr', project_id: 'site-backup' });

    const leaky = await world({ leaky: true });
    await syncRequestVectors(leaky.env);
    expect((await searchRequests(ctxOf(leaky.env, PARTNER), 'kitchen ticket')).map((h) => h.id)).toEqual([leaky.ids.printer]);
  });

  it('answers by keywords when the setting is off or the model fails', async () => {
    const w = await world();
    await syncRequestVectors(w.env);
    await setting(w.env, 'search_semantic', 'off');
    const before = w.calls.length;
    expect(await searchRequests(ctxOf(w.env, OWNER), 'kitchen ticket')).toEqual([]);
    expect((await searchRequests(ctxOf(w.env, OWNER), 'hoá đơn')).map((h) => h.id)).toEqual([w.ids.invoice]);
    expect(w.calls).toHaveLength(before);

    const down = await world({ broken: true });
    expect((await searchRequests(ctxOf(down.env, OWNER), 'hoá đơn')).map((h) => h.id)).toEqual([down.ids.invoice]);
  });

  it('honours search_semantic_min', async () => {
    const w = await world();
    await syncRequestVectors(w.env);
    // "printer login" is half about printing: cosine ~0.71 with the kitchen requests.
    expect(await searchRequests(ctxOf(w.env, OWNER), 'printer login')).toHaveLength(2);
    await setting(w.env, 'search_semantic_min', '0.9');
    expect(await searchRequests(ctxOf(w.env, OWNER), 'printer login')).toEqual([]);
  });
});

describe('similarRequests by meaning', () => {
  it('warns about a request worded differently, within the caller\'s organisation', async () => {
    const w = await world();
    await syncRequestVectors(w.env);
    const hits = await similarRequests(ctxOf(w.env, PARTNER), { text: 'Kitchen ticket printer stopped' });
    expect(hits.map((h) => h.id)).toEqual([w.ids.printer]);
    expect(hits[0]!.similarity).toBe(1);
    // Half related (0.71) stays under intake_similar_semantic_min (0.8): no warning.
    expect(await similarRequests(ctxOf(w.env, PARTNER), { text: 'printer login' })).toEqual([]);
  });
});

describe('embedBatches', () => {
  it('keeps count x longest under the model limit and the order as given', () => {
    const long = 'a'.repeat(6000);
    const texts = [...Array.from({ length: 40 }, (_, i) => `${i} ${long}`.slice(0, 6000)), 'ngắn', 'gọn'];
    const batches = embedBatches(texts);
    expect(batches.flat()).toEqual(texts);
    for (const batch of batches) expect(batch.length * Math.max(...batch.map((t) => t.length))).toBeLessThanOrEqual(90_000);
    expect(batches.length).toBe(3);
    expect(embedBatches([])).toEqual([]);
    expect(embedBatches(['một', 'hai'])).toEqual([['một', 'hai']]);
  });
});

describe('embedding cost', () => {
  it('adds up index and query calls per month', async () => {
    const w = await world();
    await syncRequestVectors(w.env);
    await searchRequests(ctxOf(w.env, OWNER), 'kitchen ticket');
    await searchRequests(ctxOf(w.env, OWNER), 'vat invoice');
    const usage = await embeddingUsage(w.env);
    expect(usage.map((u) => [u.purpose, u.calls, u.texts])).toEqual([['index', 1, 3], ['query', 2, 2]]);
    for (const row of usage) {
      expect(row.month).toMatch(/^\d{4}-\d{2}$/);
      expect(row.tokens).toBeGreaterThan(0);
      expect(row.cost_usd).toBeCloseTo(row.tokens * 0.012 / 1_000_000, 12);
    }
  });

  it('search_index reports status and usage to staff only; search_requests is the hybrid search', async () => {
    const w = await world();
    const index = TOOLS.find((t) => t.name === 'search_index')!;
    const out = await index.run(ctxOf(w.env, OWNER), { action: 'sync', batch: 2 }) as { synced: { embedded: number }; indexed: number; pending: number; usage: unknown[] };
    expect(out).toMatchObject({ synced: { embedded: 2 }, semantic: 'on', indexed: 2, pending: 1 });
    expect(out.usage).toHaveLength(1);
    await expect(index.run(ctxOf(w.env, PARTNER), {})).rejects.toThrow();
    await syncRequestVectors(w.env);
    const search = TOOLS.find((t) => t.name === 'search_requests')!;
    const hits = await search.run(ctxOf(w.env, PARTNER), { q: 'kitchen ticket' }) as Array<{ id: number }>;
    expect(hits.map((h) => h.id)).toEqual([w.ids.printer]);
  });
});
