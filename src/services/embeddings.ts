// Text embeddings and the vector index behind semantic search (RT-1688 slice 2 and 5, ADR 0174). Two small ports keep
// the drivers out of the search code: an Embedder (Workers AI) and a VectorIndex (Vectorize). Both are optional: with
// either binding missing, or setting `search_semantic` = "off", semantic search is simply away and keywords answer.
import { nowIso, type Env } from '../env';
import { getSetting } from './settings';

/** Multilingual (Vietnamese and English in one space), 1024 dimensions; the Vectorize index is created to match. */
export const EMBEDDING_MODEL = '@cf/baai/bge-m3';
const SEMANTIC_KEY = 'search_semantic';
/** Setting `embedding_usd_per_mtok`: list price per million input tokens (default 0.012, Workers AI bge-m3). */
const PRICE_KEY = 'embedding_usd_per_mtok';
const DEFAULT_PRICE = 0.012;
/** Workers AI returns no token count for embeddings: Vietnamese text runs near 3 characters per token. */
const CHARS_PER_TOKEN = 3;
const TEXT_MAX = 6000;
/** Count x longest text of one model call, in characters: about 30,000 tokens, half the model's limit. */
const BATCH_CHARS = 90_000;

export type EmbedPurpose = 'index' | 'query';
interface VectorItem { id: string; values: number[]; metadata: Record<string, string> }
interface VectorMatch { id: string; score: number }
interface VectorIndex {
  upsert(items: VectorItem[]): Promise<void>;
  query(vector: number[], opts: { topK: number; filter?: Record<string, string> }): Promise<VectorMatch[]>;
  remove(ids: string[]): Promise<void>;
}
interface Embedder { embed(texts: string[]): Promise<number[][]> }
export interface SemanticPorts { embedder: Embedder; index: VectorIndex }

export const clip = (text: string): string => text.replace(/\s+/g, ' ').trim().slice(0, TEXT_MAX);

/**
 * Splits the texts into model calls, order kept. The model pads every text of a call to the longest one and refuses a
 * call above 60,000 tokens (error 8007), so a call's cost is count x longest: each batch stays under BATCH_CHARS.
 */
export function embedBatches(texts: readonly string[]): string[][] {
  const batches: string[][] = [];
  let batch: string[] = [];
  let longest = 0;
  for (const text of texts) {
    const next = Math.max(longest, text.length, 1);
    if (batch.length > 0 && next * (batch.length + 1) > BATCH_CHARS) {
      batches.push(batch);
      batch = [];
      longest = 0;
    }
    batch.push(text);
    longest = Math.max(longest, text.length, 1);
  }
  if (batch.length) batches.push(batch);
  return batches;
}

function embedderOf(env: Env): Embedder | null {
  const ai = env.AI;
  if (!ai) return null;
  return {
    async embed(texts) {
      const vectors: number[][] = [];
      for (const batch of embedBatches(texts)) {
        const out = await ai.run(EMBEDDING_MODEL, { text: batch }) as { data?: unknown } | null;
        const data = out?.data;
        if (!Array.isArray(data) || data.length !== batch.length || !data.every((v) => Array.isArray(v) && v.length > 0)) {
          throw new Error(`embedding model ${EMBEDDING_MODEL} answered ${Array.isArray(data) ? data.length : 'no'} vectors for ${batch.length} texts`);
        }
        vectors.push(...(data as number[][]));
      }
      return vectors;
    },
  };
}

function indexOf(env: Env): VectorIndex | null {
  const store = env.REQUEST_VECTORS;
  if (!store) return null;
  return {
    upsert: async (items) => { if (items.length) await store.upsert(items); },
    query: async (vector, opts) => (await store.query(vector, { topK: opts.topK, returnMetadata: 'none', ...(opts.filter ? { filter: opts.filter } : {}) }))
      .matches.map((m) => ({ id: String(m.id), score: Number(m.score) })),
    remove: async (ids) => { if (ids.length) await store.deleteByIds(ids); },
  };
}

/** The ports of semantic search, or null when it is off (a binding missing, or setting `search_semantic` = "off"). */
export async function semanticPorts(env: Env): Promise<SemanticPorts | null> {
  const embedder = embedderOf(env);
  const index = indexOf(env);
  if (!embedder || !index) return null;
  return (await getSetting(env, SEMANTIC_KEY)).trim().toLowerCase() === 'off' ? null : { embedder, index };
}

/** Adds one embedding call to the month's total (slice 5). A failed write is logged and never fails the search. */
async function recordEmbedding(env: Env, purpose: EmbedPurpose, texts: readonly string[]): Promise<void> {
  try {
    const price = Number(await getSetting(env, PRICE_KEY));
    const tokens = Math.ceil(texts.reduce((sum, t) => sum + t.length, 0) / CHARS_PER_TOKEN);
    const cost = tokens * (Number.isFinite(price) && price > 0 ? price : DEFAULT_PRICE) / 1_000_000;
    const at = nowIso();
    await env.DB.prepare(
      `INSERT INTO embedding_usage (month, model, purpose, calls, texts, tokens, cost_usd, updated_at) VALUES (?, ?, ?, 1, ?, ?, ?, ?)
       ON CONFLICT (month, model, purpose) DO UPDATE SET calls = calls + 1, texts = texts + excluded.texts,
         tokens = tokens + excluded.tokens, cost_usd = cost_usd + excluded.cost_usd, updated_at = excluded.updated_at`,
    ).bind(at.slice(0, 7), EMBEDDING_MODEL, purpose, texts.length, tokens, cost, at).run();
  } catch (error) {
    console.error(JSON.stringify({ event: 'embedding_usage_record_failed', purpose, error: String(error) }));
  }
}

/** Embeds the texts and records the call. */
export async function embedTexts(env: Env, ports: SemanticPorts, purpose: EmbedPurpose, texts: string[]): Promise<number[][]> {
  if (texts.length === 0) return [];
  const vectors = await ports.embedder.embed(texts);
  await recordEmbedding(env, purpose, texts);
  return vectors;
}

export interface EmbeddingUsageRow { month: string; model: string; purpose: EmbedPurpose; calls: number; texts: number; tokens: number; cost_usd: number }

/** The embedding spend of the last months, newest first (tokens are an estimate: see CHARS_PER_TOKEN). */
export async function embeddingUsage(env: Env, months = 6): Promise<EmbeddingUsageRow[]> {
  return (await env.DB.prepare(
    'SELECT month, model, purpose, calls, texts, tokens, cost_usd FROM embedding_usage ORDER BY month DESC, purpose LIMIT ?',
  ).bind(Math.max(1, months) * 4).all<EmbeddingUsageRow>()).results;
}
