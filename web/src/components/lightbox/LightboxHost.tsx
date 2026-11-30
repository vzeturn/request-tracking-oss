import { useCallback, useEffect, useReducer, useRef } from 'react';
import { createPortal } from 'react-dom';
import { CLOSED, downloadUrl, isOpen, isPlainLeftClick, lightboxReducer, type LightboxItem } from './model';
import { Lightbox } from './Lightbox';
import './lightbox.css';

/** Pictures that open in the viewer: attachment thumbnails and pictures inside a rich-text description. */
const IMAGE_LINK = 'a.shot, a.rich-img';
/** One gallery per group: a message's attachments or one rich-text block. */
const GROUP = '.gallery, .rich-text';

function itemOf(link: HTMLAnchorElement): LightboxItem {
  const src = link.getAttribute('href') ?? '';
  const img = link.querySelector('img');
  const name = link.dataset.name || link.title || img?.getAttribute('alt') || decodeURIComponent(src.split('/').pop() ?? '') || 'Ảnh';
  return { src, name, download: link.dataset.download || downloadUrl(src) };
}

/**
 * Mounted once next to the app: a plain left click on any picture link opens the in-page viewer instead of a new tab.
 * The link keeps its href, so Ctrl/Cmd-click, middle-click and "open in new tab" from the context menu still work.
 */
export function LightboxHost() {
  const [state, dispatch] = useReducer(lightboxReducer, CLOSED);
  const origin = useRef<HTMLElement | null>(null);

  useEffect(() => {
    const onClick = (event: MouseEvent) => {
      if (!isPlainLeftClick(event) || !(event.target instanceof Element)) return;
      const link = event.target.closest<HTMLAnchorElement>(IMAGE_LINK);
      if (!link || !link.getAttribute('href')) return;
      const group = link.closest(GROUP) ?? link.parentElement;
      const links = group ? [...group.querySelectorAll<HTMLAnchorElement>(IMAGE_LINK)] : [link];
      event.preventDefault();
      origin.current = link;
      dispatch({ type: 'open', items: links.map(itemOf), index: Math.max(0, links.indexOf(link)) });
    };
    document.addEventListener('click', onClick);
    return () => document.removeEventListener('click', onClick);
  }, []);

  const close = useCallback(() => {
    dispatch({ type: 'close' });
    const back = origin.current;
    origin.current = null;
    // The thumbnail may sit in a folded gallery; fall back to its visible "+N" tile so focus never drops to <body>.
    const target = back && !back.hidden ? back : back?.closest(GROUP)?.querySelector<HTMLElement>('a.shot.more');
    target?.focus({ preventScroll: true });
  }, []);

  if (!isOpen(state)) return null;
  return createPortal(<Lightbox state={state} dispatch={dispatch} onClose={close} />, document.body);
}
