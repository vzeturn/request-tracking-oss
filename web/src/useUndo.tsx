import { useQueryClient } from '@tanstack/react-query';
import { createContext, useCallback, useContext, useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import type { RequestDetail } from '@shared';
import { UNDO_MS, UndoStore, overlay, type UndoJob } from './undo';
import { errorText, useActionToast, useToast } from './components/ui';

export type RunUndoable = (job: UndoJob) => void;

interface UndoApi { run: RunUndoable; store: UndoStore }
const UndoContext = createContext<UndoApi | null>(null);

export const useUndo = (): RunUndoable => {
  const api = useContext(UndoContext);
  return api ? api.run : () => undefined;
};

/**
 * What to show for a request: the server's copy with the waiting changes laid over it (RT-0366 L2). Use it as the
 * query's `select`, so a refetch or live update never wipes a change that is still waiting for its 5 seconds.
 */
export function useOptimisticView(requestId: number): (server: RequestDetail) => RequestDetail {
  const store = useContext(UndoContext)?.store;
  const entries = useSyncExternalStore(store ? store.subscribe : () => () => undefined, store ? store.getEntries : () => []);
  return useCallback((server) => overlay(entries, requestId, server), [entries, requestId]);
}

/**
 * Optimistic update with a 5 second way back, the TanStack Query way. The cache keeps the server's copy and the screen
 * lays the waiting changes over it; the call is deferred, so "Hoàn tác" has nothing to revert on the server. A server
 * error drops just that change, says why and gives back what was typed; once, after the call, the data is refetched.
 * Leaving the page sends everything waiting at once; Ctrl+Z takes back the latest change.
 */
export function UndoProvider({ children }: { children: ReactNode }) {
  const queryClient = useQueryClient();
  const toast = useToast();
  const actionToast = useActionToast();
  const [store] = useState(() => new UndoStore());
  const toastRef = useRef(toast);
  toastRef.current = toast;
  const actionRef = useRef(actionToast);
  actionRef.current = actionToast;
  const dismissers = useRef(new Map<number, () => void>());

  const run = useCallback<RunUndoable>((job) => {
    const key = ['request', job.requestId];
    const entry = store.add(job, {
      onLeavePending: () => { dismissers.current.get(entryId())?.(); },
      onSuccess: (next) => { queryClient.setQueryData(key, next); },
      onError: (error) => { toastRef.current(errorText(error), true); },
      onSettled: () => {
        dismissers.current.delete(entryId());
        void queryClient.invalidateQueries({ queryKey: key });
        void queryClient.invalidateQueries({ queryKey: ['requests'] });
      },
    });
    function entryId() { return entry.id; }
    const remove = actionRef.current({
      text: job.text, label: 'Hoàn tác', ms: UNDO_MS,
      onAction: () => { store.undo(entry.id); },
      onPause: () => entry.handle.pause(), onResume: () => entry.handle.resume(),
    });
    // Undone from the keyboard (Ctrl+Z) or by the button, the toast goes with it.
    dismissers.current.set(entry.id, remove);
  }, [queryClient, store]);

  useEffect(() => {
    const sendAll = () => { void store.flushAll(true); };
    const onKey = (event: KeyboardEvent) => {
      if (!(event.ctrlKey || event.metaKey) || event.shiftKey || event.key.toLowerCase() !== 'z') return;
      const target = event.target as HTMLElement | null;
      if (target && (target.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName))) return;
      const latest = store.latestUndoable();
      if (!latest) return;
      event.preventDefault();
      store.undo(latest.id);
    };
    const onLeave = (event: BeforeUnloadEvent) => { if (store.warnOnLeave) event.preventDefault(); };
    window.addEventListener('pagehide', sendAll);
    window.addEventListener('keydown', onKey);
    window.addEventListener('beforeunload', onLeave);
    return () => {
      window.removeEventListener('pagehide', sendAll);
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('beforeunload', onLeave);
      sendAll();
    };
  }, [store]);

  // Undone changes: remove their toasts too.
  useEffect(() => store.subscribe(() => {
    const live = new Set(store.getEntries().filter((e) => e.handle.state === 'pending').map((e) => e.id));
    for (const [id, remove] of dismissers.current) if (!live.has(id)) { remove(); dismissers.current.delete(id); }
  }), [store]);

  const [api] = useState<UndoApi>(() => ({ run, store }));
  return <UndoContext.Provider value={api}>{children}</UndoContext.Provider>;
}
