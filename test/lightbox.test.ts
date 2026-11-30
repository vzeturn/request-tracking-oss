import { describe, expect, it } from 'vitest';
import {
  CLOSED, counter, downloadUrl, isOpen, isPlainLeftClick, keyAction, lightboxReducer, neighbours, swipeAction,
  type LightboxItem, type LightboxState,
} from '../web/src/components/lightbox/model';

const items: LightboxItem[] = ['a.png', 'b.png', 'c.png'].map((name, i) => ({ src: `/api/attachments/${i}`, name, download: `/api/attachments/${i}?download=1` }));
const open = (index = 0): LightboxState => lightboxReducer(CLOSED, { type: 'open', items, index });
const click = { button: 0, ctrlKey: false, metaKey: false, shiftKey: false, altKey: false, defaultPrevented: false };

describe('lightbox model', () => {
  it('opens at the clicked picture and closes back to nothing', () => {
    const state = open(1);
    expect(isOpen(state)).toBe(true);
    expect(state.index).toBe(1);
    expect(counter(state)).toBe('2 / 3');
    expect(lightboxReducer(state, { type: 'close' })).toEqual(CLOSED);
    expect(isOpen(lightboxReducer(CLOSED, { type: 'open', items: [], index: 0 }))).toBe(false);
  });

  it('clamps an out-of-range start index', () => {
    expect(open(9).index).toBe(2);
    expect(open(-3).index).toBe(0);
  });

  it('moves next and previous with wrap-around and resets zoom', () => {
    const zoomed = lightboxReducer(open(2), { type: 'toggleZoom' });
    expect(zoomed.zoom).toBe(2);
    const next = lightboxReducer(zoomed, { type: 'next' });
    expect(next.index).toBe(0);
    expect(next.zoom).toBe(1);
    expect(lightboxReducer(next, { type: 'prev' }).index).toBe(2);
  });

  it('does not move with a single picture', () => {
    const one = lightboxReducer(CLOSED, { type: 'open', items: [items[0]!], index: 0 });
    expect(lightboxReducer(one, { type: 'next' })).toBe(one);
    expect(neighbours(one)).toEqual([]);
  });

  it('toggles and clamps zoom', () => {
    const state = open();
    expect(lightboxReducer(lightboxReducer(state, { type: 'toggleZoom' }), { type: 'toggleZoom' }).zoom).toBe(1);
    expect(lightboxReducer(state, { type: 'zoom', zoom: 12 }).zoom).toBe(4);
    expect(lightboxReducer(state, { type: 'zoom', zoom: 0.2 }).zoom).toBe(1);
    expect(lightboxReducer(state, { type: 'zoom', zoom: Number.NaN }).zoom).toBe(1);
    expect(lightboxReducer(CLOSED, { type: 'toggleZoom' })).toBe(CLOSED);
  });

  it('maps keys to actions', () => {
    expect(keyAction('Escape')).toEqual({ type: 'close' });
    expect(keyAction('ArrowRight')).toEqual({ type: 'next' });
    expect(keyAction('ArrowLeft')).toEqual({ type: 'prev' });
    expect(keyAction('+')).toEqual({ type: 'zoom', zoom: 2 });
    expect(keyAction('0')).toEqual({ type: 'zoom', zoom: 1 });
    expect(keyAction('a')).toBeNull();
  });

  it('turns a sideways swipe into next/prev only at fit size', () => {
    expect(swipeAction(-80, 10, 1)).toEqual({ type: 'next' });
    expect(swipeAction(80, -5, 1)).toEqual({ type: 'prev' });
    expect(swipeAction(30, 0, 1)).toBeNull();
    expect(swipeAction(-80, 90, 1)).toBeNull();
    expect(swipeAction(-200, 0, 2)).toBeNull();
  });

  it('opens the viewer only on a plain left click', () => {
    expect(isPlainLeftClick(click)).toBe(true);
    expect(isPlainLeftClick({ ...click, button: 1 })).toBe(false);
    expect(isPlainLeftClick({ ...click, ctrlKey: true })).toBe(false);
    expect(isPlainLeftClick({ ...click, metaKey: true })).toBe(false);
    expect(isPlainLeftClick({ ...click, shiftKey: true })).toBe(false);
    expect(isPlainLeftClick({ ...click, defaultPrevented: true })).toBe(false);
  });

  it('builds download links and neighbours', () => {
    expect(downloadUrl('/api/attachments/abc')).toBe('/api/attachments/abc?download=1');
    expect(downloadUrl('/api/attachments/abc?download=1')).toBe('/api/attachments/abc?download=1');
    expect(downloadUrl('blob:http://x/1')).toBe('blob:http://x/1');
    expect(neighbours(open(0))).toEqual([1, 2]);
    expect(neighbours(lightboxReducer(CLOSED, { type: 'open', items: items.slice(0, 2), index: 0 }))).toEqual([1]);
  });
});
