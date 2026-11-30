import { MAX_CHAT_DRAFTS, type ChatModelDraft } from '../ai/chat';
import type { IntakeDraftData } from '../ai/intake';
import type { SimilarRef } from './requestSimilar';
import type { Env } from '../env';
import { requestCode, validateRequestInput } from '../shared';

/**
 * The drafts of one chat conversation (RT-1690, ADR 0063 revision 2026-11-30). A conversation holds up to
 * MAX_CHAT_DRAFTS drafts, each with a key ("d1", "d2", …) that stays the same across turns; a draft turned into a
 * request keeps its place and is frozen. chat_sessions.draft holds them as a JSON array (older rows: one draft object).
 */
export interface StoredDraft { key: string; draft: IntakeDraftData; ready: boolean }
export interface ChatRequestRef { id: number; code: string; title: string; status: string; project_id: string }
export interface ChatDraftView {
  key: string; draft: IntakeDraftData; ready: boolean; gaps: Record<string, string>; request: { id: number; code: string } | null;
  /** RT-1688: existing requests an open draft may repeat (shown as a warning with links, never a block). */
  similar?: SimilarRef[];
}
/** A request the conversation created, with the draft it came from. */
export type CreatedRef = ChatRequestRef & { key: string };

export interface ChatSessionRow {
  id: number; user_email: string; user_name: string; transcript: string; draft: string; pending: string;
  request_id: number | null; created_at: string;
}

/** Reads chat_sessions.draft: '' (none), the array, or the single draft object rows had before RT-1690. */
export function readDrafts(text: string): StoredDraft[] {
  if (!text) return [];
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    console.error(JSON.stringify({ event: 'chat_drafts_unreadable', error: String(error) }));
    return [];
  }
  if (Array.isArray(value)) {
    return value.filter((item): item is StoredDraft => !!item && typeof item === 'object' && typeof (item as StoredDraft).key === 'string' && !!(item as StoredDraft).draft);
  }
  // One draft object: the conversation had a single draft, and its confirm button never looked at a ready flag.
  const single = value && typeof value === 'object' ? (value as Partial<IntakeDraftData>) : null;
  if (!single || !(String(single.title ?? '').trim() || String(single.description ?? '').trim())) return [];
  return [{ key: 'd1', draft: single as IntakeDraftData, ready: true }];
}

const isBlank = (draft: IntakeDraftData): boolean => !draft.title.trim() && !draft.description.trim();

/**
 * Folds the model's drafts of one turn into the stored ones (pure). A draft is matched by its key; when the model
 * sent no key at all, by position among the drafts not created yet. Created drafts never change. An open draft the
 * model no longer returns is dropped only when `dropUnmentioned` (a drafting turn that returned at least one draft).
 */
export function mergeDrafts(stored: StoredDraft[], incoming: ChatModelDraft[], created: ReadonlySet<string>, dropUnmentioned: boolean): StoredDraft[] {
  const filled = incoming.filter((item) => !isBlank(item));
  if (filled.length === 0) return stored;
  const keyOf = (item: ChatModelDraft): string => (item.key ?? '').trim();
  const keyed = filled.some((item) => stored.some((have) => have.key === keyOf(item)));
  // A draft that names a created one is that request again: it is not written a second time.
  const fresh = filled.filter((item) => !created.has(keyOf(item))).slice(0, MAX_CHAT_DRAFTS);
  const open = stored.filter((item) => !created.has(item.key));
  const updates = new Map<string, StoredDraft>();
  const added: StoredDraft[] = [];
  let position = 0;
  let next = stored.reduce((max, item) => Math.max(max, Number(/^d(\d+)$/.exec(item.key)?.[1] ?? 0)), 0);
  for (const { key: rawKey, ready, ...draft } of fresh) {
    const key = (rawKey ?? '').trim();
    const target = keyed ? open.find((have) => have.key === key && !updates.has(have.key)) : open[position++];
    if (target) { updates.set(target.key, { key: target.key, draft, ready }); continue; }
    next += 1;
    added.push({ key: `d${next}`, draft, ready });
  }
  const kept = stored.flatMap((item): StoredDraft[] => {
    if (created.has(item.key)) return [item];
    const update = updates.get(item.key);
    return update ? [update] : dropUnmentioned ? [] : [item];
  });
  return [...kept, ...added].slice(0, Math.max(MAX_CHAT_DRAFTS, kept.length));
}

const gapsOf = (draft: IntakeDraftData): Record<string, string> =>
  validateRequestInput({ ...draft, severity: draft.severity ?? '', type: draft.type ?? '' }).errors;

/** The drafts as the page shows them: a created one carries its request, an open one is ready when nothing is missing. */
export function draftViews(stored: StoredDraft[], created: CreatedRef[]): ChatDraftView[] {
  return stored.map((item): ChatDraftView => {
    const request = created.find((ref) => ref.key === item.key);
    const gaps = request ? {} : gapsOf(item.draft);
    return {
      key: item.key, draft: item.draft, ready: !request && item.ready && Object.keys(gaps).length === 0, gaps,
      request: request ? { id: request.id, code: request.code } : null,
    };
  });
}

interface RefRow { draft_key: string; id: number; title: string; status: string; project_id: string }
const refOf = (row: RefRow): CreatedRef => ({ key: row.draft_key, id: row.id, code: requestCode(row.id), title: row.title, status: row.status, project_id: row.project_id });

/** The requests a conversation created, oldest first. */
export async function sessionRequests(env: Env, session: Pick<ChatSessionRow, 'id' | 'request_id'>): Promise<CreatedRef[]> {
  const { results } = await env.DB.prepare(
    `SELECT c.draft_key, r.id, r.title, r.status, r.project_id FROM chat_session_requests c JOIN requests r ON r.id = c.request_id
      WHERE c.session_id = ? ORDER BY c.id`,
  ).bind(session.id).all<RefRow>();
  if (results.length > 0 || !session.request_id) return results.map(refOf);
  // A request created by the version before migration 0152's back-fill ran again (gradual deploy): the session's own mark.
  const first = await env.DB.prepare("SELECT 'd1' AS draft_key, id, title, status, project_id FROM requests WHERE id = ?").bind(session.request_id).first<RefRow>();
  return first ? [refOf(first)] : [];
}

export const publicRef = ({ key: _key, ...ref }: CreatedRef): ChatRequestRef => ref;

/** What the model is told about the conversation's drafts, so it updates them (by key) instead of writing them again. */
export function draftState(stored: StoredDraft[], created: CreatedRef[]): string {
  if (stored.length === 0 && created.length === 0) return '';
  const done = new Map(created.map((ref) => [ref.key, ref]));
  return JSON.stringify({
    drafts: stored.filter((item) => !done.has(item.key)).map((item) => ({ key: item.key, ready: item.ready, ...item.draft })),
    created_requests: created.map((ref) => ({ key: ref.key, code: ref.code, title: ref.title })),
  }, null, 1);
}
