import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef } from 'react';
import { useMe } from './App';
import { useToast } from './components/ui';

/** What the hub sends when a request changed (RT-0366, ADR 0062): no content, the page refetches it. */
interface LiveEvent { type: 'request.changed'; request_id: number; code: string; at: string; actor_name: string; actor_id: string }

const RETRY_MIN_MS = 3_000;
const RETRY_MAX_MS = 60_000;
const TOAST_GAP_MS = 4_000;

/** Same opaque id the hub puts on events (src/live/publish.ts liveActorId): SHA-256('rt-live:' + id), first 16 hex. */
export async function liveActorId(id: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`rt-live:${id.toLowerCase()}`));
  return [...new Uint8Array(digest)].slice(0, 8).map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

/** "AI vừa cập nhật" or "<tên> vừa cập nhật"; on the list it also names the request. */
export const liveText = (event: Pick<LiveEvent, 'actor_name' | 'code'>, withCode: boolean): string =>
  `${event.actor_name} vừa cập nhật${withCode ? ` ${event.code}` : ''}`;

/**
 * Keeps a page in step with changes made elsewhere: one request (detail page) or the list. Each event refetches the
 * matching queries and says politely who changed it. The browser reconnects a dropped stream by itself; a refused
 * one (signed out, live updates off) is retried with a growing pause.
 */
export function useLive(requestId?: number): void {
  const queryClient = useQueryClient();
  const toast = useToast();
  const me = useMe();
  // Kept in refs so a new toast function or profile does not reopen the stream.
  const toastRef = useRef(toast);
  toastRef.current = toast;
  const myId = useRef('');
  const email = me.user.email;
  useEffect(() => {
    let current = true;
    liveActorId(email).then((id) => { if (current) myId.current = id; }, (error: unknown) => {
      // Without SubtleCrypto (an insecure origin) own changes are announced too; nothing else is lost.
      console.warn('live: cannot derive own id', error);
    });
    return () => { current = false; };
  }, [email]);

  useEffect(() => {
    if (typeof EventSource === 'undefined') return undefined;
    if (requestId !== undefined && !(Number.isInteger(requestId) && requestId > 0)) return undefined;
    const url = requestId === undefined ? '/api/live' : `/api/live?request=${requestId}`;
    let source: EventSource | undefined;
    let timer: number | undefined;
    let pause = RETRY_MIN_MS;
    let lastToast = 0;
    let stopped = false;
    let opened = false;

    const onEvent = (message: MessageEvent<string>) => {
      let event: LiveEvent;
      try {
        event = JSON.parse(message.data) as LiveEvent;
      } catch (error) {
        console.warn('live: unreadable event', error);
        return;
      }
      void queryClient.invalidateQueries({ queryKey: ['request', event.request_id] });
      void queryClient.invalidateQueries({ queryKey: ['requests'] });
      // A change may raise or settle an owner toast (RT-0866).
      void queryClient.invalidateQueries({ queryKey: ['owner-alerts'] });
      // Your own change already shows; a burst of changes is said once.
      if (event.actor_id === myId.current || Date.now() - lastToast < TOAST_GAP_MS) return;
      lastToast = Date.now();
      toastRef.current(liveText(event, requestId === undefined));
    };

    const open = () => {
      if (stopped) return;
      source = new EventSource(url);
      source.onopen = () => {
        pause = RETRY_MIN_MS;
        // After a drop, changes may have been missed while the stream was down: read everything again once.
        if (opened) {
          void queryClient.invalidateQueries({ queryKey: requestId === undefined ? ['requests'] : ['request', requestId] });
        }
        opened = true;
      };
      source.onmessage = onEvent;
      source.onerror = () => {
        // CONNECTING = the browser retries on its own; CLOSED = it gave up (an error answer), so we retry later.
        if (source?.readyState !== EventSource.CLOSED) return;
        source.close();
        timer = window.setTimeout(open, pause);
        pause = Math.min(pause * 2, RETRY_MAX_MS);
      };
    };
    open();
    return () => {
      stopped = true;
      window.clearTimeout(timer);
      source?.close();
    };
  }, [requestId, queryClient]);
}
