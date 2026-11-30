// Requests in the vector index (RT-1688 slice 2, ADR 0174): the cron keeps one vector per request up to date and
// rankByVectors is the second ranker of searchRequests. The index holds numbers plus the project and organisation ids
// (for the filter); what a person may see is still decided by the SQL scope when the hits are loaded.
import { nowIso, type Env } from '../env';
import { scopedOrg } from './context';
import { EMBEDDING_MODEL, clip, embedTexts, semanticPorts } from './embeddings';
import type { Ranker } from './requestSearch';
import { getSetting } from './settings';

/** Setting `search_semantic_min` (0..1, default 0.45): the cosine similarity from which a request counts as related. */
const MIN_KEY = 'search_semantic_min';
// Measured on the live index (2026-11-30): unrelated queries top out near 0.41, paraphrases of a request score 0.50-0.58.
const DEFAULT_MIN = 0.45;
const TOP_K = 20;
const SYNC_BATCH = 40;
const SYNC_BATCH_MAX = 100;
const TEXT_COLUMNS = ['title', 'description', 'business_reason', 'current_behavior', 'expected_behavior', 'steps_to_reproduce', 'acceptance_criteria', 'solution', 'result'] as const;

async function sha256(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

async function minimum(env: Env): Promise<number> {
  const n = Number(await getSetting(env, MIN_KEY));
  return Number.isFinite(n) && n > 0 && n <= 1 ? n : DEFAULT_MIN;
}

/**
 * Vector ranker: requests whose meaning is close to the query, by cosine similarity (the score), best first. [] when
 * semantic search is off. A failure of the model or the index is logged and answers []: keywords keep the search up.
 */
export const rankByVectors: Ranker = async (ctx, query, opts) => {
  const text = clip(query);
  if (text === '') return [];
  try {
    const ports = await semanticPorts(ctx.env);
    if (!ports) return [];
    const [vector] = await embedTexts(ctx.env, ports, 'query', [text]);
    if (!vector) return [];
    const org = scopedOrg(ctx);
    const filter = { ...(org !== null ? { org } : {}), ...(opts.project ? { project_id: opts.project } : {}) };
    const [matches, min] = await Promise.all([
      ports.index.query(vector, { topK: TOP_K, ...(Object.keys(filter).length ? { filter } : {}) }),
      minimum(ctx.env),
    ]);
    return matches
      .map((m) => ({ id: Number(m.id), score: m.score }))
      .filter((m) => Number.isInteger(m.id) && m.score >= min && m.id !== opts.exclude_id)
      .sort((a, b) => b.score - a.score);
  } catch (error) {
    console.error(JSON.stringify({ event: 'request_search_vector_failed', error: String(error) }));
    return [];
  }
};

export interface VectorSync { state: 'off' | 'ok'; embedded: number; unchanged: number; removed: number; pending: number }
interface PendingRow extends Record<(typeof TEXT_COLUMNS)[number], string | null> {
  id: number; project_id: string; org: string; updated_at: string; content_hash: string | null;
}

/**
 * One round of keeping the index in step (cron, and the search_index tool for a back-fill): embeds the requests that
 * are new or whose text changed, newest change first, and drops the vectors of requests that no longer exist. A request
 * whose text did not change (a status move) costs no model call.
 */
export async function syncRequestVectors(env: Env, batch = SYNC_BATCH): Promise<VectorSync> {
  const ports = await semanticPorts(env);
  if (!ports) return { state: 'off', embedded: 0, unchanged: 0, removed: 0, pending: 0 };
  const size = Math.min(Math.max(Math.trunc(batch) || SYNC_BATCH, 1), SYNC_BATCH_MAX);
  const due = 'e.request_id IS NULL OR e.source_updated_at <> r.updated_at OR e.model <> ?';
  const { results } = await env.DB.prepare(
    `SELECT r.id, r.project_id, p.org, r.updated_at, e.content_hash, ${TEXT_COLUMNS.map((c) => `r.${c}`).join(', ')}
       FROM requests r JOIN projects p ON p.id = r.project_id LEFT JOIN request_embeddings e ON e.request_id = r.id
      WHERE ${due} ORDER BY r.updated_at DESC LIMIT ?`,
  ).bind(EMBEDDING_MODEL, size).all<PendingRow>();
  const rows = await Promise.all(results.map(async (row) => {
    const text = clip(TEXT_COLUMNS.map((c) => row[c] ?? '').filter(Boolean).join('\n'));
    return { row, text, hash: await sha256(`${EMBEDDING_MODEL}\n${row.project_id}\n${row.org}\n${text}`) };
  }));
  const changed = rows.filter((r) => r.hash !== r.row.content_hash && r.text !== '');
  const vectors = await embedTexts(env, ports, 'index', changed.map((r) => r.text));
  await ports.index.upsert(changed.map((r, i) => ({ id: String(r.row.id), values: vectors[i]!, metadata: { project_id: r.row.project_id, org: r.row.org } })));
  const at = nowIso();
  if (rows.length) {
    await env.DB.batch(rows.map((r) => env.DB.prepare(
      `INSERT INTO request_embeddings (request_id, content_hash, model, source_updated_at, embedded_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (request_id) DO UPDATE SET content_hash = excluded.content_hash, model = excluded.model,
         source_updated_at = excluded.source_updated_at, embedded_at = excluded.embedded_at`,
    ).bind(r.row.id, r.hash, EMBEDDING_MODEL, r.row.updated_at, at)));
  }
  const gone = (await env.DB.prepare(
    'SELECT e.request_id FROM request_embeddings e LEFT JOIN requests r ON r.id = e.request_id WHERE r.id IS NULL LIMIT 100',
  ).all<{ request_id: number }>()).results.map((r) => r.request_id);
  if (gone.length) {
    await ports.index.remove(gone.map(String));
    await env.DB.prepare(`DELETE FROM request_embeddings WHERE request_id IN (${gone.map(() => '?').join(',')})`).bind(...gone).run();
  }
  const pending = await env.DB.prepare(
    `SELECT COUNT(*) AS n FROM requests r LEFT JOIN request_embeddings e ON e.request_id = r.id WHERE ${due}`,
  ).bind(EMBEDDING_MODEL).first<number>('n') ?? 0;
  if (changed.length || gone.length) console.info(JSON.stringify({ event: 'request_vectors_synced', embedded: changed.length, unchanged: rows.length - changed.length, removed: gone.length, pending }));
  return { state: 'ok', embedded: changed.length, unchanged: rows.length - changed.length, removed: gone.length, pending };
}

/** How far the index is: vectors on record and requests still to embed. */
export async function vectorStatus(env: Env): Promise<{ semantic: 'on' | 'off'; model: string; indexed: number; pending: number }> {
  const on = (await semanticPorts(env)) !== null;
  const indexed = await env.DB.prepare('SELECT COUNT(*) AS n FROM request_embeddings').first<number>('n') ?? 0;
  const pending = await env.DB.prepare(
    'SELECT COUNT(*) AS n FROM requests r LEFT JOIN request_embeddings e ON e.request_id = r.id WHERE e.request_id IS NULL OR e.source_updated_at <> r.updated_at OR e.model <> ?',
  ).bind(EMBEDDING_MODEL).first<number>('n') ?? 0;
  return { semantic: on ? 'on' : 'off', model: EMBEDDING_MODEL, indexed, pending };
}
