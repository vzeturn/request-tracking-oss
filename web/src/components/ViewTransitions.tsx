import { useEffect, useLayoutEffect, useRef } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';

/** First path segments the SPA's router owns; any other link (logout, files, API) is left to the browser. */
const APP_SECTIONS = new Set(['', 'acceptance', 'admin', 'app', 'chat', 'costs', 'customers', 'documents', 'evidence', 'library', 'machines', 'metrics', 'new', 'privacy', 'r', 'roadmap', 'voice']);
/** Longest the old view is held while the new route renders; past it the transition finishes anyway. */
const HOLD_MS = 300;

type StartViewTransition = (update: () => Promise<void>) => { finished: Promise<void> };

/** The in-app path a link points at when a view transition should carry it, or null when the browser handles it. */
export function routeTarget(href: string, origin: string, current: string): string | null {
  const url = new URL(href, origin);
  if (url.origin !== origin || !APP_SECTIONS.has(url.pathname.split('/')[1] ?? '')) return null;
  if (url.pathname + url.search === current) return null;
  return `${url.pathname}${url.search}${url.hash}`;
}

/** The anchor of a plain left click that nothing else has handled, or null. */
function plainLinkClick(event: MouseEvent): HTMLAnchorElement | null {
  if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return null;
  const anchor = (event.target as Element | null)?.closest?.('a[href]');
  if (!(anchor instanceof HTMLAnchorElement) || anchor.target || anchor.hasAttribute('download') || anchor.closest('[data-no-vt]')) return null;
  return anchor;
}

/**
 * Route changes cross-fade through the View Transitions API (RT-0863) where the browser has it and the person has not
 * asked for reduced motion; otherwise links behave exactly as before. No animation library: the browser snapshots the
 * old view, the router renders the new one, and motion.css styles the hand-over.
 */
export function ViewTransitions() {
  const navigate = useNavigate();
  const location = useLocation();
  const pending = useRef<(() => void) | null>(null);

  useLayoutEffect(() => {
    pending.current?.();
    pending.current = null;
  }, [location.key]);

  useEffect(() => {
    const start = (document as Document & { startViewTransition?: StartViewTransition }).startViewTransition;
    if (typeof start !== 'function') return undefined;
    const reduce = window.matchMedia('(prefers-reduced-motion: reduce)');
    const onClick = (event: MouseEvent) => {
      if (reduce.matches) return;
      const anchor = plainLinkClick(event);
      const to = anchor && routeTarget(anchor.href, window.location.origin, `${window.location.pathname}${window.location.search}`);
      if (!to) return;
      // The router's own Link skips a click already handled; other handlers on the way still run.
      event.preventDefault();
      start.call(document, () => new Promise<void>((resolve) => {
        const timer = window.setTimeout(resolve, HOLD_MS);
        pending.current = () => { window.clearTimeout(timer); resolve(); };
        navigate(to);
      }));
    };
    document.addEventListener('click', onClick, true);
    return () => document.removeEventListener('click', onClick, true);
  }, [navigate]);

  return null;
}
