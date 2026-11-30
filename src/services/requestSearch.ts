// Keyword search over requests (RT-1688 slice 1, ADR 0174). Ranking is separate from fetching: a ranker returns ids
// with a score, fuseRanks merges several rankers (reciprocal rank fusion) and fetchHits loads what the caller may see.
// Two rankers: FTS5 bm25 (here) and the vector index (requestVectors.ts, off when its bindings are missing).
// Visibility is the request list's rule (scopedOrg): a partner only ever gets requests of their organisation's projects.
import { invalid } from '../env';
import { requestCode, type Status } from '../shared';
import { scopedOrg, type Ctx } from './context';
import { listRequests } from './requests';
import { rankByVectors } from './requestVectors';
import { FTS_TABLE, FTS_WEIGHTS, endsInWord, ftsPhrase, isFtsError, searchTokens, snippetOf } from './requestSearchQuery';

export interface SearchHit { id: number; code: string; title: string; status: Status; project_id: string; snippet: string; score: number }

export interface SearchOpts {
  /** Hits returned (default SEARCH_LIMIT, at most SEARCH_LIMIT_MAX). */
  limit?: number;
  project?: string;
  status?: string[];
  /** 'all' (default): every word must match; 'any': one word is enough (wider, for look-alike detection). */
  mode?: 'all' | 'any';
  /** A request to leave out (the one being compared). */
  exclude_id?: number;
}

/** One ranker's answer: best first; a higher score is a better match. */
export interface Ranked { id: number; score: number }
export type Ranker = (ctx: Ctx, query: string, opts: SearchOpts) => Promise<Ranked[]>;

const SEARCH_LIMIT = 20;
const SEARCH_LIMIT_MAX = 50;
const SEARCH_QUERY_MAX = 200;
/** The usual constant of reciprocal rank fusion. */
const RRF_K = 60;

const limitOf = (opts: SearchOpts): number => Math.min(Math.max(Math.trunc(opts.limit ?? SEARCH_LIMIT) || SEARCH_LIMIT, 1), SEARCH_LIMIT_MAX);

/** The WHERE tail every search query shares: the caller's organisation (same helper as the list) and the optional narrowing. */
function scopeSql(ctx: Ctx, opts: SearchOpts): { sql: string; binds: unknown[] } {
  const where: string[] = [];
  const binds: unknown[] = [];
  const org = scopedOrg(ctx);
  if (org !== null) { where.push('p.org = ?'); binds.push(org); }
  if (opts.project) { where.push('r.project_id = ?'); binds.push(opts.project); }
  if (opts.status?.length) { where.push(`r.status IN (${opts.status.map(() => '?').join(',')})`); binds.push(...opts.status); }
  if (opts.exclude_id) { where.push('r.id <> ?'); binds.push(opts.exclude_id); }
  return { sql: where.map((w) => ` AND ${w}`).join(''), binds };
}

/** FTS5 ranker: bm25 over the index (title and code weigh most), newest change first among equals. [] when the text has no searchable word. */
export const rankByKeywords: Ranker = async (ctx, query, opts) => {
  const match = ftsPhrase(query, { prefix: endsInWord(query), mode: opts.mode });
  if (match === null) return [];
  const scope = scopeSql(ctx, opts);
  const { results } = await ctx.env.DB.prepare(
    `SELECT r.id AS id, bm25(${FTS_TABLE}, ${FTS_WEIGHTS.join(', ')}) AS rank
       FROM ${FTS_TABLE} JOIN requests r ON r.id = ${FTS_TABLE}.rowid JOIN projects p ON p.id = r.project_id
      WHERE ${FTS_TABLE} MATCH ?${scope.sql}
      ORDER BY rank, r.updated_at DESC, r.id DESC LIMIT ?`,
  ).bind(match, ...scope.binds, limitOf(opts)).all<{ id: number; rank: number }>();
  // bm25 is "smaller is better" (negative); the port speaks "higher is better".
  return results.map((row) => ({ id: row.id, score: -row.rank }));
};

/** Reciprocal rank fusion of several best-first lists: score = sum of 1 / (k + position). Pure. */
export function fuseRanks(lists: ReadonlyArray<readonly Ranked[]>, k = RRF_K): Ranked[] {
  const score = new Map<number, number>();
  for (const list of lists) {
    list.forEach((hit, i) => score.set(hit.id, (score.get(hit.id) ?? 0) + 1 / (k + i + 1)));
  }
  return [...score.entries()].map(([id, s]) => ({ id, score: s })).sort((a, b) => b.score - a.score || b.id - a.id);
}

const TEXT_COLUMNS = ['description', 'business_reason', 'current_behavior', 'expected_behavior', 'steps_to_reproduce', 'acceptance_criteria', 'solution', 'result'] as const;

/**
 * Loads the ranked ids as hits, in ranked order. The organisation scope is applied again here, whatever the ranker
 * did: a ranker that reads another store (the vector index) can never widen what a person sees.
 */
export async function fetchHits(ctx: Ctx, ranked: readonly Ranked[], query: string, opts: SearchOpts = {}): Promise<SearchHit[]> {
  if (ranked.length === 0) return [];
  const scope = scopeSql(ctx, opts);
  const { results } = await ctx.env.DB.prepare(
    `SELECT r.id, r.title, r.status, r.project_id, ${TEXT_COLUMNS.map((c) => `r.${c}`).join(', ')}
       FROM requests r JOIN projects p ON p.id = r.project_id
      WHERE r.id IN (${ranked.map(() => '?').join(',')})${scope.sql}`,
  ).bind(...ranked.map((r) => r.id), ...scope.binds).all<Record<string, unknown>>();
  const rows = new Map(results.map((row) => [row.id as number, row]));
  const tokens = searchTokens(query);
  const hits: SearchHit[] = [];
  for (const { id, score } of ranked) {
    const row = rows.get(id);
    if (!row) continue;
    hits.push({
      id, code: requestCode(id), title: row.title as string, status: row.status as Status, project_id: row.project_id as string,
      snippet: snippetOf(TEXT_COLUMNS.map((c) => String(row[c] ?? '')), tokens), score,
    });
  }
  return hits;
}

/** RT-0042, rt42 or 42: the request that code names. */
const codeOf = (query: string): number | null => {
  const digits = /^(?:rt-?)?(\d{1,9})$/i.exec(query.trim())?.[1];
  return digits && Number(digits) > 0 ? Number(digits) : null;
};

/** The pre-FTS path (LIKE over title, description and newest comments) as a ranker: used when the index cannot answer. */
const rankByLike: Ranker = async (ctx, query, opts) => {
  const rows = await listRequests(ctx, { q: query, project: opts.project, status: opts.status });
  return rows.filter((r) => r.id !== opts.exclude_id).slice(0, limitOf(opts)).map((r, i) => ({ id: r.id, score: 1 / (RRF_K + i + 1) }));
};

/**
 * Search requests by words: ranked hits the caller may see. A typed code puts that request first. When the text has no
 * searchable word, or the index is missing or refuses the expression, the LIKE path answers instead (logged).
 * `rankers` is the fusion seam: with more than one, their lists are merged by reciprocal rank fusion.
 */
export async function searchRequests(ctx: Ctx, query: string, opts: SearchOpts = {}, rankers: readonly Ranker[] = [rankByKeywords, rankByVectors]): Promise<SearchHit[]> {
  // A trailing space is kept: it says the last word is finished (matched whole, not as a prefix).
  const text = query.replace(/\s+/g, ' ').trimStart();
  if (text.trim() === '') return [];
  if (text.length > SEARCH_QUERY_MAX) throw invalid(`Từ khoá tìm kiếm dài tối đa ${SEARCH_QUERY_MAX} ký tự.`);
  let ranked: Ranked[];
  try {
    const lists = searchTokens(text).length === 0 ? [await rankByLike(ctx, text, opts)] : await Promise.all(rankers.map((rank) => rank(ctx, text, opts)));
    // A ranker with nothing to say (semantic search off, no related request) leaves the other's order and scores as they are.
    const answered = lists.filter((list) => list.length > 0);
    ranked = answered.length <= 1 ? [...(answered[0] ?? [])] : fuseRanks(answered);
  } catch (error) {
    if (!isFtsError(error)) throw error;
    console.error(JSON.stringify({ event: 'request_search_fts_unavailable', where: 'search', error: String(error) }));
    ranked = await rankByLike(ctx, text, opts);
  }
  const code = codeOf(text);
  if (code !== null) {
    const top = ranked[0]?.score ?? 0;
    ranked = [{ id: code, score: top + 1 }, ...ranked.filter((r) => r.id !== code)];
  }
  return fetchHits(ctx, ranked.slice(0, limitOf(opts)), text, opts);
}
