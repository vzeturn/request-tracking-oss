import type { ChatDraftView, ChatRequestRef } from '../../api';

/** Key of the one draft an older server reports through the legacy draft / ready / gaps fields; never sent as draft_key. */
export const LEGACY_KEY = '';

/** One row of the "requests of this conversation" panel (RT-1690): a draft not created yet, or a created request. */
export type PanelItem =
  | { id: string; kind: 'draft'; view: ChatDraftView }
  | { id: string; kind: 'request'; ref: ChatRequestRef; view: ChatDraftView | null };

export const draftId = (key: string): string => `d:${key}`;
export const requestId = (id: number): string => `r:${id}`;

/** Every draft in the assistant's order (a created one shown as its request), then requests no draft points to. */
export function panelItems(drafts: ChatDraftView[], requests: ChatRequestRef[]): PanelItem[] {
  const byId = new Map(requests.map((ref) => [ref.id, ref]));
  const seen = new Set<number>();
  const items = drafts.map((view): PanelItem => {
    if (!view.request) return { id: draftId(view.key), kind: 'draft', view };
    seen.add(view.request.id);
    const ref = byId.get(view.request.id)
      ?? { id: view.request.id, code: view.request.code, title: view.draft.title ?? '', status: '', project_id: view.draft.project_id ?? '' };
    return { id: requestId(ref.id), kind: 'request', ref, view };
  });
  for (const ref of requests) if (!seen.has(ref.id)) items.push({ id: requestId(ref.id), kind: 'request', ref, view: null });
  return items;
}

interface TurnDrafts { drafts?: ChatDraftView[]; draft: Record<string, string | null> | null; ready: boolean; gaps: Record<string, string> }
/** The drafts after a turn. A server without drafts[] reports one draft in the legacy fields; created ones are kept. */
export function draftsOf(data: TurnDrafts, previous: ChatDraftView[]): ChatDraftView[] {
  if (data.drafts) return data.drafts;
  const created = previous.filter((view) => view.request);
  return data.draft ? [...created, { key: LEGACY_KEY, draft: data.draft, ready: data.ready, gaps: data.gaps ?? {}, request: null }] : created;
}

interface Made { id: number; code: string; title: string; status: string; project_id: string }
interface ConfirmOutcome { drafts?: ChatDraftView[]; requests?: ChatRequestRef[]; request?: Made | null }
/** The requests one confirm created; a server without requests[] created exactly the one it returns. */
export function createdRefs(done: ConfirmOutcome): ChatRequestRef[] {
  if (done.requests) return done.requests;
  const made = done.request;
  return made ? [{ id: made.id, code: made.code, title: made.title, status: made.status, project_id: made.project_id }] : [];
}

/** The drafts after a confirm; without drafts[] the confirmed draft (by key, else the first ready one) is marked created. */
export function draftsAfterCreate(previous: ChatDraftView[], done: ConfirmOutcome, draftKey?: string): ChatDraftView[] {
  if (done.drafts) return done.drafts;
  const made = done.request;
  if (!made) return previous;
  const target = previous.find((view) => !view.request && (draftKey !== undefined ? view.key === draftKey : view.ready));
  return previous.map((view) => (view === target ? { ...view, request: { id: made.id, code: made.code } } : view));
}

/** Adds or refreshes requests by id, keeping the order they were first seen in. */
export function mergeRequests(previous: ChatRequestRef[], added: ChatRequestRef[]): ChatRequestRef[] {
  const fresh = new Map(added.map((ref) => [ref.id, ref]));
  const kept = previous.map((ref) => fresh.get(ref.id) ?? ref);
  const known = new Set(previous.map((ref) => ref.id));
  return [...kept, ...added.filter((ref) => !known.has(ref.id))];
}

export const readyDrafts = (drafts: ChatDraftView[]): ChatDraftView[] => drafts.filter((view) => view.ready && !view.request);

const MB = 1024 * 1024;
/** What one turn may carry for the assistant to read: the limits of the server's document analysis. */
export const TURN_LIMITS = { files: 5, fileBytes: 15 * MB, totalBytes: 20 * MB } as const;

/**
 * Splits the files of a turn: those the assistant can read (type and size within the analysis limits) travel with the
 * turn; the rest are only named to it. Every staged file is still attached to the created requests.
 */
export function splitTurnFiles<F extends { name: string; size: number }>(files: F[], extensions: string[]): { send: F[]; nameOnly: F[] } {
  const send: F[] = [];
  const nameOnly: F[] = [];
  let total = 0;
  for (const file of files) {
    const extension = file.name.includes('.') ? file.name.split('.').pop()!.toLowerCase() : '';
    const fits = extensions.includes(extension) && file.size <= TURN_LIMITS.fileBytes
      && send.length < TURN_LIMITS.files && total + file.size <= TURN_LIMITS.totalBytes;
    if (fits) { send.push(file); total += file.size; } else nameOnly.push(file);
  }
  return { send, nameOnly };
}
