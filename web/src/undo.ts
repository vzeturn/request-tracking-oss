import { RULES, availableActions, type ActorKind, type CommentDto, type Priority, type RequestDetail } from '@shared';

/** How long a change can be taken back before it is sent (RT-0366 L2). */
export const UNDO_MS = 5_000;

export type DeferredState = 'pending' | 'committing' | 'done' | 'undone' | 'failed';

export interface DeferredOptions<R> {
  delayMs?: number;
  /** The server call; it runs once, after the delay or on flush, and never when the change was undone. */
  commit: (keepalive: boolean) => Promise<R>;
  /** Puts the screen back as it was before the optimistic change (undo and server failure). */
  restore: () => void;
  /** The change stopped being undoable: its time ran out, or it was flushed. */
  onCommitStart?: () => void;
  onSuccess?: (result: R) => void;
  onError?: (error: unknown) => void;
  /** After either outcome of the server call. */
  onSettled?: () => void;
}

export interface Deferred {
  readonly state: DeferredState;
  /** Cancels the pending call and restores the screen; false when it is too late. */
  undo: () => boolean;
  /** Sends the call now instead of waiting (leaving the page); `keepalive` lets the request outlive the page. */
  flush: (keepalive?: boolean) => Promise<void>;
  /** Stops the clock while the user is reading the toast; `resume` carries on with what was left. */
  pause: () => void;
  resume: () => void;
  /** Resolves when the change is finally sent, answered, or undone. */
  readonly settled: Promise<void>;
}

/**
 * A change that is already shown but not yet sent: the call waits `delayMs` so "Hoàn tác" has nothing to revert on the
 * server. A failed call restores the screen. Pure of React so it can be tested with fake timers.
 */
export function deferCommit<R>(options: DeferredOptions<R>): Deferred {
  let state: DeferredState = 'pending';
  let timer: ReturnType<typeof setTimeout> | undefined;
  let resolveSettled!: () => void;
  const settled = new Promise<void>((resolve) => { resolveSettled = resolve; });

  const delay = options.delayMs ?? UNDO_MS;
  let deadline = Date.now() + delay;
  let remaining = delay;

  const run = async (keepalive = false): Promise<void> => {
    if (state !== 'pending') return settled;
    if (timer !== undefined) clearTimeout(timer);
    state = 'committing';
    options.onCommitStart?.();
    try {
      const result = await options.commit(keepalive);
      state = 'done';
      options.onSuccess?.(result);
    } catch (error) {
      state = 'failed';
      options.restore();
      options.onError?.(error);
    } finally {
      options.onSettled?.();
      resolveSettled();
    }
    return undefined;
  };
  timer = setTimeout(() => { void run(); }, delay);

  return {
    get state() { return state; },
    undo: () => {
      if (state !== 'pending') return false;
      if (timer !== undefined) clearTimeout(timer);
      state = 'undone';
      options.restore();
      options.onSettled?.();
      resolveSettled();
      return true;
    },
    flush: run,
    pause: () => {
      if (state !== 'pending' || timer === undefined) return;
      clearTimeout(timer);
      timer = undefined;
      remaining = Math.max(0, deadline - Date.now());
    },
    resume: () => {
      if (state !== 'pending' || timer !== undefined) return;
      deadline = Date.now() + remaining;
      timer = setTimeout(() => { void run(); }, remaining);
    },
    settled,
  };
}

// ---------- the expected new state of a request, shown before the server answers ----------

/** Approving: the request moves to the status the rule names and the owner's decision is stamped. */
export function approvedView(request: RequestDetail, actor: ActorKind, by: string, nowIso: string, note = ''): RequestDetail {
  const status = RULES.approve.to as RequestDetail['status'];
  return {
    ...request, status, can_edit: false, decided_by: by, decided_at: nowIso, decision_note: note,
    actions: availableActions(status, actor),
  };
}

export const withPriority = (request: RequestDetail, priority: Priority): RequestDetail => ({ ...request, priority });

/** A comment added at once with a temporary negative id; the server's copy replaces it. */
export function withPendingComment(
  request: RequestDetail, comment: Pick<CommentDto, 'author' | 'author_kind' | 'body' | 'internal'>, tempId: number, nowIso: string,
): RequestDetail {
  const added: CommentDto = { id: tempId, request_id: request.id, source: 'web', kind: 'comment', created_at: nowIso, ...comment };
  return { ...request, comments: [...request.comments, added] };
}

/** Comments not yet confirmed by the server carry a negative id. */
export const isPendingComment = (comment: Pick<CommentDto, 'id'>): boolean => comment.id < 0;

// ---------- the changes waiting for their 5 seconds ----------

export interface UndoJob {
  requestId: number;
  /** What the toast says while the change can still be taken back, e.g. "Đã duyệt AAA-12". */
  text: string;
  /** The expected new state, laid over whatever the server last said. */
  optimistic: (current: RequestDetail) => RequestDetail;
  /** The server call, made after the 5 seconds (or when the page is left). */
  commit: (keepalive: boolean) => Promise<RequestDetail>;
  /** The user took the change back, e.g. to give a comment's text back to the composer. */
  onUndo?: () => void;
  /** The server refused: the screen is already restored; this gives back what the user typed. */
  onFailure?: () => void;
  /** Files are uploaded with the call, so closing the tab would lose them: ask before leaving. */
  warnOnLeave?: boolean;
}

export interface UndoEntry { id: number; job: UndoJob; handle: Deferred }

export interface UndoHooks {
  /** The change can no longer be undone (time ran out, flushed, undone or failed). */
  onLeavePending?: () => void;
  onSuccess?: (next: RequestDetail) => void;
  onError?: (error: unknown) => void;
  onSettled?: () => void;
  delayMs?: number;
}

/** Applies every waiting change of one request, oldest first, on top of the server's copy. */
export const overlay = (entries: readonly UndoEntry[], requestId: number, server: RequestDetail): RequestDetail =>
  entries.reduce((view, entry) => (entry.job.requestId === requestId ? entry.job.optimistic(view) : view), server);

/**
 * Holds the changes shown but not yet sent. The cache keeps what the server said; the screen shows that with the
 * waiting changes laid over it, so a live refresh cannot wipe them and undoing one cannot erase another.
 */
export class UndoStore {
  private entries: readonly UndoEntry[] = [];
  private nextId = 1;
  private readonly listeners = new Set<() => void>();

  subscribe = (listener: () => void): (() => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; };
  getEntries = (): readonly UndoEntry[] => this.entries;
  private set(entries: readonly UndoEntry[]) { this.entries = entries; for (const listener of [...this.listeners]) listener(); }
  private drop(id: number) { this.set(this.entries.filter((entry) => entry.id !== id)); }

  add(job: UndoJob, hooks: UndoHooks = {}): UndoEntry {
    const id = this.nextId++;
    const handle: Deferred = deferCommit<RequestDetail>({
      delayMs: hooks.delayMs,
      commit: job.commit,
      restore: () => this.drop(id),
      onCommitStart: () => hooks.onLeavePending?.(),
      onSuccess: (next) => { hooks.onSuccess?.(next); this.drop(id); },
      onError: (error) => { job.onFailure?.(); hooks.onError?.(error); },
      onSettled: () => hooks.onSettled?.(),
    });
    const entry: UndoEntry = { id, job, handle };
    this.set([...this.entries, entry]);
    return entry;
  }

  /** "Hoàn tác": only the chosen change goes; the others stay on screen. */
  undo(id: number): boolean {
    const entry = this.entries.find((item) => item.id === id);
    if (!entry || !entry.handle.undo()) return false;
    entry.job.onUndo?.();
    return true;
  }

  /** The newest change that can still be taken back (for Ctrl+Z). */
  latestUndoable(): UndoEntry | undefined {
    return [...this.entries].reverse().find((entry) => entry.handle.state === 'pending');
  }

  /** True while something would be lost by closing the page. */
  get warnOnLeave(): boolean {
    return this.entries.some((entry) => entry.job.warnOnLeave && (entry.handle.state === 'pending' || entry.handle.state === 'committing'));
  }

  /** Sends everything waiting at once: the page is being left. */
  async flushAll(keepalive = false): Promise<void> {
    await Promise.all(this.entries.map((entry) => entry.handle.flush(keepalive)));
  }
}
