import { useRef, useState, type Dispatch } from 'react';
import { swipeAction, type LightboxAction, type LightboxItem } from './model';
import { Bi } from '../../i18n/Bi';
import { both } from '../../i18n';

type Point = { x: number; y: number };
type Props = { item: LightboxItem; zoom: number; dispatch: Dispatch<LightboxAction>; onClose: () => void };

const distance = (a: Point, b: Point): number => Math.hypot(a.x - b.x, a.y - b.y);
const DOUBLE_TAP_MS = 300;

/**
 * One picture on the dark scrim. Keyed by the picture, so its loading state and pan offset start fresh for each one.
 * Pointer events cover mouse and touch alike: drag pans a zoomed picture, a sideways swipe moves to the neighbour,
 * two fingers pinch, a double tap or double click toggles zoom, and a click on the scrim (not the picture) closes.
 */
export function Stage({ item, zoom, dispatch, onClose }: Props) {
  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>('loading');
  const [pan, setPan] = useState<Point>({ x: 0, y: 0 });
  const [dragging, setDragging] = useState(false);
  const stage = useRef<HTMLDivElement>(null);
  const pointers = useRef(new Map<number, Point>());
  const start = useRef<Point>({ x: 0, y: 0 });
  const last = useRef<Point>({ x: 0, y: 0 });
  const pinch = useRef<{ dist: number; zoom: number } | null>(null);
  const moved = useRef(false);
  const lastTap = useRef(0);
  // Pointer capture retargets pointerup/click to the stage, so where the press began is remembered here.
  const onScrim = useRef(false);

  const shown = zoom > 1 ? pan : { x: 0, y: 0 };

  const clampPan = (next: Point): Point => {
    const box = stage.current?.getBoundingClientRect();
    if (!box) return next;
    const maxX = (box.width * (zoom - 1)) / 2;
    const maxY = (box.height * (zoom - 1)) / 2;
    return { x: Math.max(-maxX, Math.min(maxX, next.x)), y: Math.max(-maxY, Math.min(maxY, next.y)) };
  };

  const onPointerDown = (event: React.PointerEvent) => {
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    const point = { x: event.clientX, y: event.clientY };
    pointers.current.set(event.pointerId, point);
    event.currentTarget.setPointerCapture(event.pointerId);
    if (pointers.current.size === 2) {
      const [a, b] = [...pointers.current.values()];
      pinch.current = { dist: distance(a!, b!), zoom };
      return;
    }
    start.current = point;
    last.current = point;
    moved.current = false;
    onScrim.current = event.target === event.currentTarget;
    setDragging(true);
  };

  const onPointerMove = (event: React.PointerEvent) => {
    if (!pointers.current.has(event.pointerId)) return;
    const point = { x: event.clientX, y: event.clientY };
    pointers.current.set(event.pointerId, point);
    if (pinch.current && pointers.current.size === 2) {
      const [a, b] = [...pointers.current.values()];
      moved.current = true;
      dispatch({ type: 'zoom', zoom: pinch.current.zoom * (distance(a!, b!) / Math.max(1, pinch.current.dist)) });
      return;
    }
    if (distance(point, start.current) > 6) moved.current = true;
    if (zoom > 1) {
      const dx = point.x - last.current.x;
      const dy = point.y - last.current.y;
      setPan((current) => clampPan({ x: current.x + dx, y: current.y + dy }));
    }
    last.current = point;
  };

  const onPointerUp = (event: React.PointerEvent) => {
    if (!pointers.current.delete(event.pointerId)) return;
    setDragging(false);
    if (pinch.current) {
      if (pointers.current.size === 0) pinch.current = null;
      return;
    }
    const dx = event.clientX - start.current.x;
    const dy = event.clientY - start.current.y;
    const swipe = swipeAction(dx, dy, zoom);
    if (swipe) { dispatch(swipe); return; }
    // Touch has no dependable dblclick, so a second tap within 300 ms on the picture toggles zoom.
    if (event.pointerType !== 'mouse' && !moved.current && !onScrim.current) {
      const now = event.timeStamp;
      if (now - lastTap.current < DOUBLE_TAP_MS) { lastTap.current = 0; setPan({ x: 0, y: 0 }); dispatch({ type: 'toggleZoom' }); }
      else lastTap.current = now;
    }
  };

  const onClick = () => {
    if (moved.current) { moved.current = false; return; }
    if (onScrim.current) onClose();
  };

  const onDoubleClick = (event: React.MouseEvent) => {
    if (event.button !== 0 || onScrim.current) return;
    setPan({ x: 0, y: 0 });
    dispatch({ type: 'toggleZoom' });
  };

  return (
    <div
      ref={stage} className={`lb-stage${zoom > 1 ? ' zoomed' : ''}${dragging ? ' dragging' : ''}`}
      onPointerDown={onPointerDown} onPointerMove={onPointerMove} onPointerUp={onPointerUp} onPointerCancel={onPointerUp}
      onClick={onClick} onDoubleClick={onDoubleClick}
    >
      {status === 'loading' && <span className="lb-spinner" role="status" aria-label={both('aria.loadingImage')} />}
      {status === 'error' && (
        <p className="lb-error" role="alert">
          <Bi k="lb.failed" />{' '}
          <a href={item.src} target="_blank" rel="noopener noreferrer"><Bi k="lb.tryTab" /></a>
        </p>
      )}
      <img
        className="lb-img" src={item.src} alt={item.name} draggable={false} hidden={status === 'error'}
        style={{ transform: `translate3d(${shown.x}px, ${shown.y}px, 0) scale(${zoom})`, opacity: status === 'ready' ? 1 : 0 }}
        onLoad={() => setStatus('ready')}
        onError={() => setStatus('error')}
      />
    </div>
  );
}
