import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { TIP_EVENT, installBilingualTouch } from '../i18n/reveal';

interface Shown { text: string; x: number; y: number; below: boolean }
const GAP = 8;
const EDGE = 12;
const MAX_WIDTH = 260;

/**
 * One tooltip for the whole app. Any element with `data-tip` shows it on hover or keyboard focus, rendered in a portal so
 * rows that clip their overflow never cut it off. The element still carries an aria-label, so the tip is for sighted
 * readers only and is hidden from assistive technology. It also installs the touch reveal of bilingual labels (RT-0996),
 * which asks for a tip through TIP_EVENT because touch has no hover.
 */
export function TipLayer() {
  const [shown, setShown] = useState<Shown | null>(null);

  useEffect(() => {
    let current: Element | null = null;
    const show = (target: EventTarget | null) => {
      const el = target instanceof Element ? target.closest('[data-tip]') : null;
      if (el === current) return;
      current = el;
      const text = el?.getAttribute('data-tip');
      if (!el || !text) { setShown(null); return; }
      const box = el.getBoundingClientRect();
      const below = box.top < 64;
      const half = Math.min(MAX_WIDTH, window.innerWidth - EDGE * 2) / 2;
      const x = Math.min(Math.max(box.left + box.width / 2, EDGE + half), window.innerWidth - EDGE - half);
      setShown({ text, x, y: below ? box.bottom + GAP : box.top - GAP, below });
    };
    const hide = () => { current = null; setShown(null); };
    const over = (e: PointerEvent) => { if (e.pointerType !== 'touch') show(e.target); };
    const focus = (e: FocusEvent) => show(e.target);
    const key = (e: KeyboardEvent) => { if (e.key === 'Escape') hide(); };
    const asked = (e: Event) => { const el = (e as CustomEvent<Element | null>).detail; if (el) show(el); else hide(); };
    const untouch = installBilingualTouch(document);
    document.addEventListener(TIP_EVENT, asked);
    document.addEventListener('pointerover', over);
    document.addEventListener('focusin', focus);
    document.addEventListener('focusout', hide);
    document.addEventListener('keydown', key);
    window.addEventListener('scroll', hide, true);
    return () => {
      untouch();
      document.removeEventListener(TIP_EVENT, asked);
      document.removeEventListener('pointerover', over);
      document.removeEventListener('focusin', focus);
      document.removeEventListener('focusout', hide);
      document.removeEventListener('keydown', key);
      window.removeEventListener('scroll', hide, true);
    };
  }, []);

  if (!shown) return null;
  return createPortal(
    <div className={`tip-pop${shown.below ? ' below' : ''}`} style={{ left: shown.x, top: shown.y, maxWidth: MAX_WIDTH }} aria-hidden="true">
      {shown.text}
    </div>,
    document.body,
  );
}
