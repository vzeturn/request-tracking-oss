// Look-alike requests (RT-1688, ADR 0174): the duplicate warning of the chat intake and the find_similar_requests tool.
// Candidates come from the keyword index in 'any' mode (one shared word is enough), then each is scored by the share of
// title words it has in common with the text. Visibility is searchRequests' rule: a partner only sees their organisation.
import { requestCode, type Status } from '../shared';
import type { Ctx } from './context';
import { rankByKeywords, searchRequests, type Ranker } from './requestSearch';
import { rankByVectors } from './requestVectors';
import { searchTokens } from './requestSearchQuery';
import { getSetting } from './settings';

/** Setting `intake_similar_min` (0..1, default 0.5): the title-word overlap from which a request is shown as a possible duplicate. */
const SIMILAR_MIN_KEY = 'intake_similar_min';
const DEFAULT_MIN = 0.5;
/** Setting `intake_similar_semantic_min` (0..1, default 0.8): the cosine similarity from which a request worded differently is shown too. */
const SEMANTIC_MIN_KEY = 'intake_similar_semantic_min';
const DEFAULT_SEMANTIC_MIN = 0.8;
const CANDIDATES = 20;
const WARN_LIMIT = 3;

export interface SimilarRef { id: number; code: string; title: string; status: Status; project_id: string; similarity: number }
export interface SimilarQuery { text: string; project?: string; exclude_id?: number; limit?: number; /** Lowest similarity kept; default: the setting. */ min?: number }

const wordSet = (text: string): Set<string> => new Set(searchTokens(text).filter((w) => w.length > 1));

/** Share of words two texts have in common (Jaccard over folded words), 0..1: accents and case do not count. */
export function wordOverlap(a: string, b: string): number {
  const left = wordSet(a);
  const right = wordSet(b);
  if (left.size === 0 || right.size === 0) return 0;
  let shared = 0;
  for (const word of left) if (right.has(word)) shared += 1;
  return shared / (left.size + right.size - shared);
}

async function threshold(ctx: Ctx, key: string, fallback: number): Promise<number> {
  const n = Number(await getSetting(ctx.env, key));
  return Number.isFinite(n) && n > 0 && n <= 1 ? n : fallback;
}

/** Requests the caller may see whose title looks like the text, most alike first. */
export async function similarRequests(ctx: Ctx, query: SimilarQuery): Promise<SimilarRef[]> {
  const text = searchTokens(query.text).join(' ');
  if (text === '') return [];
  const [min, semanticMin] = await Promise.all([
    query.min ?? threshold(ctx, SIMILAR_MIN_KEY, DEFAULT_MIN), threshold(ctx, SEMANTIC_MIN_KEY, DEFAULT_SEMANTIC_MIN),
  ]);
  // The vector ranker runs on the text as written (accents kept) and its cosine scores are kept beside the fused order.
  const cosine = new Map<number, number>();
  const byMeaning: Ranker = async (c, _query, opts) => {
    const ranked = await rankByVectors(c, query.text, opts);
    for (const r of ranked) cosine.set(r.id, r.score);
    return ranked;
  };
  const hits = await searchRequests(ctx, `${text} `, { mode: 'any', project: query.project, exclude_id: query.exclude_id, limit: CANDIDATES }, [rankByKeywords, byMeaning]);
  // Alike by words (title overlap) or by meaning (cosine): the higher of the two is the similarity shown.
  const score = (id: number, title: string): number => {
    const words = wordOverlap(query.text, title);
    const meaning = cosine.get(id) ?? 0;
    return Math.round(Math.max(words >= min ? words : 0, meaning >= semanticMin ? meaning : 0) * 100) / 100;
  };
  return hits
    .map((hit): SimilarRef => ({ id: hit.id, code: requestCode(hit.id), title: hit.title, status: hit.status, project_id: hit.project_id, similarity: score(hit.id, hit.title) }))
    .filter((ref) => ref.similarity > 0)
    .sort((a, b) => b.similarity - a.similarity)
    .slice(0, query.limit ?? WARN_LIMIT);
}

interface DraftLike { draft: { title?: string | null; project_id?: string | null }; request: unknown; similar?: SimilarRef[] }

/** The open drafts of a conversation, each with the existing requests it may repeat (none: the field stays absent). */
export async function withSimilar<T extends DraftLike>(ctx: Ctx, views: T[]): Promise<T[]> {
  return Promise.all(views.map(async (view) => {
    const title = view.draft.title?.trim();
    if (view.request || !title) return view;
    const similar = await similarRequests(ctx, { text: title, project: view.draft.project_id || undefined });
    return similar.length ? { ...view, similar } : view;
  }));
}
