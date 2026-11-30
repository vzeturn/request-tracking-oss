import { useEffect, useRef, type Dispatch } from 'react';
import { counter, keyAction, neighbours, type LightboxAction, type LightboxState } from './model';
import { Stage } from './Stage';
import { Bi } from '../../i18n/Bi';
import { both } from '../../i18n';

const PATHS = {
  close: 'M6 6l12 12M18 6 6 18',
  prev: 'm15 5-7 7 7 7',
  next: 'm9 5 7 7-7 7',
  zoomIn: 'M11 18a7 7 0 1 0 0-14 7 7 0 0 0 0 14Zm9 2-4-4M8 11h6m-3-3v6',
  zoomOut: 'M11 18a7 7 0 1 0 0-14 7 7 0 0 0 0 14Zm9 2-4-4M8 11h6',
  download: 'M12 4v11m-5-5 5 5 5-5M5 20h14',
  open: 'M14 4h6v6m0-6-9 9M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5',
} as const;

const Glyph = ({ name }: { name: keyof typeof PATHS }) => (
  <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d={PATHS[name]} />
  </svg>
);

const FOCUSABLE = 'button:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])';

type Props = { state: LightboxState; dispatch: Dispatch<LightboxAction>; onClose: () => void };

/** Full-screen picture viewer: modal dialog with a focus trap, keyboard, swipe, zoom and pan. */
export function Lightbox({ state, dispatch, onClose }: Props) {
  const dialog = useRef<HTMLDivElement>(null);
  const closeButton = useRef<HTMLButtonElement>(null);
  const item = state.items[state.index]!;
  const many = state.items.length > 1;
  const zoomed = state.zoom > 1;

  // Lock the page behind (the phone layout scrolls inside .main, so that is locked too) and focus the dialog.
  useEffect(() => {
    document.documentElement.classList.add('lb-open');
    closeButton.current?.focus({ preventScroll: true });
    return () => document.documentElement.classList.remove('lb-open');
  }, []);

  // Fetch the neighbours ahead so the next arrow press shows a picture at once.
  useEffect(() => {
    for (const i of neighbours(state)) {
      const next = state.items[i];
      if (next) new Image().src = next.src;
    }
  }, [state]);

  const onKeyDown = (event: React.KeyboardEvent) => {
    if (event.key === 'Tab') {
      const nodes = [...(dialog.current?.querySelectorAll<HTMLElement>(FOCUSABLE) ?? [])];
      const first = nodes[0];
      const last = nodes[nodes.length - 1];
      if (!first || !last) return;
      if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
      return;
    }
    const action = keyAction(event.key);
    if (!action) return;
    event.preventDefault();
    event.stopPropagation();
    if (action.type === 'close') onClose(); else dispatch(action);
  };

  return (
    <div ref={dialog} className="lb" tabIndex={-1} role="dialog" aria-modal="true" aria-label={both('aria.viewImage', { name: item.name })} onKeyDown={onKeyDown}>
      <header className="lb-bar">
        <div className="lb-title">
          <span className="lb-name" title={item.name}>{item.name}</span>
          {many && <span className="lb-count" aria-live="polite">{counter(state)}</span>}
        </div>
        <div className="lb-tools">
          <button type="button" className="lb-btn" onClick={() => dispatch({ type: 'toggleZoom' })} aria-label={both(zoomed ? 'aria.zoomOut' : 'aria.zoomIn')} aria-pressed={zoomed}>
            <Glyph name={zoomed ? 'zoomOut' : 'zoomIn'} />
          </button>
          <a className="lb-btn" href={item.download} download={item.name} aria-label={both('aria.downloadFile', { name: item.name })}><Glyph name="download" /></a>
          <a className="lb-btn lb-tab" href={item.src} target="_blank" rel="noopener noreferrer" aria-label={both('aria.imageTab')}>
            <Glyph name="open" /><span><Bi k="lb.newTab" /></span>
          </a>
          <button ref={closeButton} type="button" className="lb-btn" onClick={onClose} aria-label={both('aria.closeViewer')}><Glyph name="close" /></button>
        </div>
      </header>

      <Stage key={item.src} item={item} zoom={state.zoom} dispatch={dispatch} onClose={onClose} />

      {many && (
        <>
          <button type="button" className="lb-nav prev" onClick={() => dispatch({ type: 'prev' })} aria-label={both('aria.prevImage')}><Glyph name="prev" /></button>
          <button type="button" className="lb-nav next" onClick={() => dispatch({ type: 'next' })} aria-label={both('aria.nextImage')}><Glyph name="next" /></button>
        </>
      )}
    </div>
  );
}
