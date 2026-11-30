import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RequestDetail } from '../src/shared';
import { UNDO_MS, UndoStore, approvedView, deferCommit, isPendingComment, overlay, withPendingComment, withPriority, type UndoJob } from '../web/src/undo';

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

const setup = (commit: () => Promise<string> = () => Promise.resolve('ok')) => {
  const calls = { commit: vi.fn(commit), restore: vi.fn(), start: vi.fn(), success: vi.fn(), error: vi.fn(), settled: vi.fn() };
  const handle = deferCommit<string>({
    commit: calls.commit, restore: calls.restore, onCommitStart: calls.start, onSuccess: calls.success, onError: calls.error, onSettled: calls.settled,
  });
  return { calls, handle };
};

describe('deferCommit', () => {
  it('sends nothing before 5 seconds and commits once after', async () => {
    const { calls, handle } = setup();
    await vi.advanceTimersByTimeAsync(UNDO_MS - 1);
    expect(calls.commit).not.toHaveBeenCalled();
    expect(handle.state).toBe('pending');
    await vi.advanceTimersByTimeAsync(1);
    await handle.settled;
    expect(calls.commit).toHaveBeenCalledTimes(1);
    expect(calls.start).toHaveBeenCalledTimes(1);
    expect(calls.success).toHaveBeenCalledWith('ok');
    expect(calls.restore).not.toHaveBeenCalled();
    expect(handle.state).toBe('done');
  });

  it('undo cancels the call and restores the screen', async () => {
    const { calls, handle } = setup();
    await vi.advanceTimersByTimeAsync(2000);
    expect(handle.undo()).toBe(true);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(calls.commit).not.toHaveBeenCalled();
    expect(calls.restore).toHaveBeenCalledTimes(1);
    expect(calls.settled).toHaveBeenCalledTimes(1);
    expect(handle.state).toBe('undone');
  });

  it('undo is too late once the call went out', async () => {
    const { calls, handle } = setup();
    await vi.advanceTimersByTimeAsync(UNDO_MS);
    await handle.settled;
    expect(handle.undo()).toBe(false);
    expect(calls.restore).not.toHaveBeenCalled();
  });

  it('flush (page left) sends at once, and only once', async () => {
    const { calls, handle } = setup();
    await handle.flush();
    await handle.flush();
    await vi.advanceTimersByTimeAsync(UNDO_MS * 2);
    expect(calls.commit).toHaveBeenCalledTimes(1);
    expect(calls.start).toHaveBeenCalledTimes(1);
    expect(handle.state).toBe('done');
  });

  it('flush after undo sends nothing', async () => {
    const { calls, handle } = setup();
    handle.undo();
    await handle.flush();
    expect(calls.commit).not.toHaveBeenCalled();
  });

  it('a server error restores the screen and reports it', async () => {
    const boom = new Error('máy chủ lỗi');
    const { calls, handle } = setup(() => Promise.reject(boom));
    await vi.advanceTimersByTimeAsync(UNDO_MS);
    await handle.settled;
    expect(calls.restore).toHaveBeenCalledTimes(1);
    expect(calls.error).toHaveBeenCalledWith(boom);
    expect(calls.success).not.toHaveBeenCalled();
    expect(calls.settled).toHaveBeenCalledTimes(1);
    expect(handle.state).toBe('failed');
  });
});

const base = {
  id: 7, status: 'submitted', priority: 'normal', comments: [], actions: ['approve', 'reject'], decided_by: null, decided_at: null, decision_note: '',
} as unknown as RequestDetail;

describe('deferCommit pause', () => {
  it('stops the clock while paused and carries on with what was left', async () => {
    const { calls, handle } = setup();
    await vi.advanceTimersByTimeAsync(3000);
    handle.pause();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(calls.commit).not.toHaveBeenCalled();
    handle.resume();
    await vi.advanceTimersByTimeAsync(1999);
    expect(calls.commit).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await handle.settled;
    expect(calls.commit).toHaveBeenCalledTimes(1);
  });
});

describe('optimistic views', () => {
  it('approving moves to the approved status, stamps the decision and recomputes the actions', () => {
    const next = approvedView(base, 'owner', 'Chủ dự án', '2026-11-20T10:00:00Z', 'ok');
    expect(next.status).toBe('approved');
    expect(next.decided_by).toBe('Chủ dự án');
    expect(next.decision_note).toBe('ok');
    expect(next.actions).not.toContain('approve');
    expect(next.can_edit).toBe(false);
    expect(base.status).toBe('submitted');
  });

  it('changing the priority leaves the rest alone', () => {
    expect(withPriority(base, 'urgent')).toMatchObject({ priority: 'urgent', status: 'submitted' });
  });

  it('a new comment is appended with a negative id until the server confirms it', () => {
    const next = withPendingComment(base, { author: 'An', author_kind: 'partner', body: 'Xin chào', internal: false }, -5, '2026-11-20T10:00:00Z');
    expect(next.comments).toHaveLength(1);
    expect(isPendingComment(next.comments[0]!)).toBe(true);
    expect(isPendingComment({ id: 12 })).toBe(false);
    expect(base.comments).toHaveLength(0);
  });
});

const server = { ...base, can_edit: true } as RequestDetail;
const job = (patch: Partial<UndoJob> & Pick<UndoJob, 'optimistic'>): UndoJob => ({
  requestId: 7, text: 't', commit: () => Promise.resolve(server), ...patch,
});
const approve = (extra: Partial<UndoJob> = {}) => job({ optimistic: (d) => ({ ...d, status: 'approved' }), ...extra });
const urgent = (extra: Partial<UndoJob> = {}) => job({ optimistic: (d) => withPriority(d, 'urgent'), ...extra });

describe('UndoStore', () => {
  it('lays waiting changes over the server copy, whatever the server says meanwhile', () => {
    const store = new UndoStore();
    store.add(approve());
    store.add(urgent());
    expect(overlay(store.getEntries(), 7, server)).toMatchObject({ status: 'approved', priority: 'urgent' });
    // A live refresh brings a different server copy: the changes are still laid over it.
    const refreshed = { ...server, title: 'đã đổi bởi người khác' } as RequestDetail;
    expect(overlay(store.getEntries(), 7, refreshed)).toMatchObject({ title: 'đã đổi bởi người khác', status: 'approved', priority: 'urgent' });
    expect(overlay(store.getEntries(), 8, server)).toEqual(server);
  });

  it('undoing one change keeps the other on screen and never sends it', async () => {
    const store = new UndoStore();
    const a = store.add(approve());
    store.add(urgent());
    expect(store.undo(a.id)).toBe(true);
    expect(overlay(store.getEntries(), 7, server)).toMatchObject({ status: 'submitted', priority: 'urgent' });
  });

  it('gives the text back on undo, and on a server failure drops only that change', async () => {
    const store = new UndoStore();
    const onUndo = vi.fn();
    const onFailure = vi.fn();
    const onError = vi.fn();
    const first = store.add(approve({ onUndo }));
    store.undo(first.id);
    expect(onUndo).toHaveBeenCalledTimes(1);
    const bad = store.add(approve({ onFailure, commit: () => Promise.reject(new Error('500')) }), { onError });
    store.add(urgent({ commit: () => new Promise(() => undefined) }));
    await vi.advanceTimersByTimeAsync(UNDO_MS);
    await bad.handle.settled;
    expect(onFailure).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(store.getEntries().map((e) => e.job.text)).toHaveLength(1);
    expect(overlay(store.getEntries(), 7, server)).toMatchObject({ status: 'submitted', priority: 'urgent' });
  });

  it('on success reports the server copy and drops the change', async () => {
    const store = new UndoStore();
    const onSuccess = vi.fn();
    const sent = store.add(approve(), { onSuccess });
    await vi.advanceTimersByTimeAsync(UNDO_MS);
    await sent.handle.settled;
    expect(onSuccess).toHaveBeenCalledWith(server);
    expect(store.getEntries()).toHaveLength(0);
  });

  it('leaving the page (provider unmount) sends every waiting change at once with keepalive', async () => {
    const store = new UndoStore();
    const commit = vi.fn((keepalive: boolean) => { void keepalive; return Promise.resolve(server); });
    const undone = store.add(approve({ commit }));
    store.undo(undone.id);
    store.add(approve({ commit }));
    store.add(urgent({ commit }));
    await store.flushAll(true);
    expect(commit).toHaveBeenCalledTimes(2);
    expect(commit.mock.calls.every(([keepalive]) => keepalive === true)).toBe(true);
    await vi.advanceTimersByTimeAsync(UNDO_MS * 2);
    expect(commit).toHaveBeenCalledTimes(2);
  });

  it('finds the latest change that can still be undone, and warns about uploads in flight', () => {
    const store = new UndoStore();
    const a = store.add(approve());
    store.add(urgent({ warnOnLeave: true }));
    expect(store.warnOnLeave).toBe(true);
    expect(store.latestUndoable()?.job.text).toBe('t');
    const latest = store.latestUndoable()!;
    store.undo(latest.id);
    expect(store.warnOnLeave).toBe(false);
    expect(store.latestUndoable()?.id).toBe(a.id);
  });
});
