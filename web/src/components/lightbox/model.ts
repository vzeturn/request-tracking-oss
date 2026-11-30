/** Pure state and input rules of the in-page image viewer (no DOM), so they can be tested on their own. */

export type LightboxItem = { src: string; name: string; download: string };

export type LightboxState = { items: LightboxItem[]; index: number; zoom: number };

export type LightboxAction =
  | { type: 'open'; items: LightboxItem[]; index: number }
  | { type: 'close' }
  | { type: 'next' }
  | { type: 'prev' }
  | { type: 'toggleZoom' }
  | { type: 'zoom'; zoom: number };

export const CLOSED: LightboxState = { items: [], index: 0, zoom: 1 };
export const MAX_ZOOM = 4;
/** Double-click / double-tap jumps between "fit" and this. */
export const STEP_ZOOM = 2;

export const isOpen = (state: LightboxState): boolean => state.items.length > 0;

const clampZoom = (zoom: number): number => Math.min(MAX_ZOOM, Math.max(1, Number.isFinite(zoom) ? zoom : 1));

export function lightboxReducer(state: LightboxState, action: LightboxAction): LightboxState {
  switch (action.type) {
    case 'open': {
      if (action.items.length === 0) return CLOSED;
      const index = Math.min(action.items.length - 1, Math.max(0, action.index));
      return { items: action.items, index, zoom: 1 };
    }
    case 'close':
      return CLOSED;
    case 'next':
    case 'prev': {
      const count = state.items.length;
      if (count < 2) return state;
      const step = action.type === 'next' ? 1 : -1;
      // Wraps around: the counter always shows where you are, so the last picture leads back to the first.
      return { ...state, index: (state.index + step + count) % count, zoom: 1 };
    }
    case 'toggleZoom':
      return isOpen(state) ? { ...state, zoom: state.zoom > 1 ? 1 : STEP_ZOOM } : state;
    case 'zoom':
      return isOpen(state) ? { ...state, zoom: clampZoom(action.zoom) } : state;
  }
}

/** What a key press does while the viewer is open, or null when the key is not ours. */
export function keyAction(key: string): LightboxAction | null {
  switch (key) {
    case 'Escape': return { type: 'close' };
    case 'ArrowRight': return { type: 'next' };
    case 'ArrowLeft': return { type: 'prev' };
    case '+': case '=': return { type: 'zoom', zoom: STEP_ZOOM };
    case '-': case '0': return { type: 'zoom', zoom: 1 };
    default: return null;
  }
}

/** A horizontal swipe on a picture at fit size moves to the neighbour; a zoomed picture pans instead. */
export function swipeAction(dx: number, dy: number, zoom: number): LightboxAction | null {
  if (zoom > 1) return null;
  if (Math.abs(dx) < 50 || Math.abs(dx) < Math.abs(dy) * 1.2) return null;
  return { type: dx < 0 ? 'next' : 'prev' };
}

/** Only a plain left click opens the viewer; Ctrl/Cmd/Shift/Alt-click and middle-click keep the browser's new tab. */
export function isPlainLeftClick(event: { button: number; ctrlKey: boolean; metaKey: boolean; shiftKey: boolean; altKey: boolean; defaultPrevented: boolean }): boolean {
  return !event.defaultPrevented && event.button === 0 && !event.ctrlKey && !event.metaKey && !event.shiftKey && !event.altKey;
}

/** The download link of an attachment URL (`/api/attachments/<id>` serves it as a file with `?download=1`). */
export function downloadUrl(src: string): string {
  return /^\/api\/attachments\/[^/?#]+$/.test(src) ? `${src}?download=1` : src;
}

/** "3 / 12" */
export const counter = (state: LightboxState): string => `${state.index + 1} / ${state.items.length}`;

/** The neighbours worth fetching ahead of time. */
export function neighbours(state: LightboxState): number[] {
  const count = state.items.length;
  if (count < 2) return [];
  const next = (state.index + 1) % count;
  const prev = (state.index - 1 + count) % count;
  return next === prev ? [next] : [next, prev];
}
