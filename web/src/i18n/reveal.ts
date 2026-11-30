/**
 * Touch screens have no hover (RT-0996), so the Vietnamese of a bilingual label is reached by touch:
 * - a long press on a button, link or tab shows the Vietnamese of every label inside it (and its tooltip) and swallows
 *   the click that would follow, so peeking never triggers the action;
 * - a tap on a plain label (a heading, a column title) toggles it.
 * The label goes back to English after a few seconds or at the next touch elsewhere.
 */
export const HOLD_MS = 450;
export const SHOW_MS = 2600;
const MOVE_PX = 10;
const INTERACTIVE = 'a[href], button, summary, label, [role="button"], [role="tab"], [role="link"], [role="menuitem"], [role="option"]';
/** Event the tooltip layer listens to: detail is the element whose tip to show, or null to hide it. */
export const TIP_EVENT = 'rt:tip';

type Timer = ReturnType<typeof setTimeout>;

export function installBilingualTouch(root: Document): () => void {
  let hold: Timer | undefined;
  let hide: Timer | undefined;
  let start: { x: number; y: number } | null = null;
  let shown: Element[] = [];
  let swallowClick = false;

  const tipFor = (el: Element | null) => root.dispatchEvent(new CustomEvent<Element | null>(TIP_EVENT, { detail: el }));
  const clear = () => {
    clearTimeout(hide);
    if (shown.length === 0) return;
    for (const el of shown) el.removeAttribute('data-reveal');
    shown = [];
    tipFor(null);
  };
  const reveal = (labels: Element[], anchor: Element) => {
    clear();
    for (const el of labels) el.setAttribute('data-reveal', '');
    shown = labels;
    tipFor(anchor);
    hide = setTimeout(clear, SHOW_MS);
  };
  const cancelHold = () => { clearTimeout(hold); start = null; };

  const down = (event: PointerEvent) => {
    if (event.pointerType !== 'touch') return;
    swallowClick = false;
    cancelHold();
    const target = event.target instanceof Element ? event.target : null;
    const label = target?.closest('.bi') ?? null;
    const host = target?.closest(INTERACTIVE) ?? null;
    if (host) {
      const labels = host.matches('.bi') ? [host] : [...host.querySelectorAll('.bi')];
      if (labels.length === 0) { clear(); return; }
      start = { x: event.clientX, y: event.clientY };
      hold = setTimeout(() => { swallowClick = true; reveal(labels, label ?? labels[0]!); }, HOLD_MS);
      return;
    }
    if (!label) { clear(); return; }
    if (shown.includes(label)) clear();
    else reveal([label], label);
  };
  const move = (event: PointerEvent) => {
    if (start && Math.hypot(event.clientX - start.x, event.clientY - start.y) > MOVE_PX) cancelHold();
  };
  const click = (event: MouseEvent) => {
    if (!swallowClick) return;
    swallowClick = false;
    event.preventDefault();
    event.stopPropagation();
  };
  // Android opens the link menu on a long press; on a bilingual label the press means "show the Vietnamese".
  const menu = (event: Event) => {
    if (event.target instanceof Element && event.target.closest('.bi')) event.preventDefault();
  };

  root.addEventListener('pointerdown', down);
  root.addEventListener('pointermove', move);
  root.addEventListener('pointerup', cancelHold);
  root.addEventListener('pointercancel', cancelHold);
  root.addEventListener('click', click, true);
  root.addEventListener('contextmenu', menu);
  return () => {
    cancelHold();
    clear();
    root.removeEventListener('pointerdown', down);
    root.removeEventListener('pointermove', move);
    root.removeEventListener('pointerup', cancelHold);
    root.removeEventListener('pointercancel', cancelHold);
    root.removeEventListener('click', click, true);
    root.removeEventListener('contextmenu', menu);
  };
}
