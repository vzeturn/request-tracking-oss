import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ACTIONS, PRIORITIES, REQUEST_TYPES, SEVERITIES, STATUSES } from '../src/shared';
import { bi, escapeHtml, serverPage } from '../src/serverPage';
import { fill, section } from '../web/src/i18n/entry';
import { actionKey, both, DICT, entry, isKey, t, tip, tVi, type Key } from '../web/src/i18n';
import { Bi } from '../web/src/i18n/Bi';
import { HOLD_MS, installBilingualTouch, SHOW_MS, TIP_EVENT } from '../web/src/i18n/reveal';

const VIETNAMESE = /[ăâđêôơưạảãàáậầấẩẫắằặẳẵẹẻẽèéệềếểễịỉĩìíọỏõòóộồốổỗợờớởỡụủũùúựừứửữỵỷỹỳý]/i;
const placeholders = (text: string) => [...text.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();

describe('the bilingual dictionary', () => {
  const entries = Object.entries(DICT) as [Key, { en: string; vi: string; hint?: string }][];

  it('gives every key some text (one side may be empty only where word order differs)', () => {
    for (const [key, value] of entries) expect(`${value.en}${value.vi}`.trim(), key).not.toBe('');
  });

  it('keeps Vietnamese out of the English side', () => {
    const leaks = entries.filter(([, value]) => VIETNAMESE.test(value.en)).map(([key]) => key);
    expect(leaks).toEqual([]);
  });

  it('uses the same placeholders in both languages', () => {
    for (const [key, value] of entries) expect(placeholders(value.vi), key).toEqual(placeholders(value.en));
  });

  it('covers every enum the screens show', () => {
    for (const s of STATUSES) expect(DICT).toHaveProperty([`status.${s}`]);
    for (const a of ACTIONS) expect(DICT).toHaveProperty([`action.${a}`]);
    for (const p of PRIORITIES) expect(DICT).toHaveProperty([`prio.${p}`]);
    for (const s of SEVERITIES) expect(DICT).toHaveProperty([`sevName.${s}`]);
    for (const r of REQUEST_TYPES) expect(DICT).toHaveProperty([`prompt.${r}`]);
  });
});

describe('the i18n helpers', () => {
  it('fills placeholders and leaves unknown ones alone', () => {
    expect(fill('Step {n}/{total} {x}', { n: 1, total: 4 })).toBe('Step 1/4 {x}');
    expect(fill('plain')).toBe('plain');
  });

  it('builds enum entries from an English and a Vietnamese map', () => {
    expect(section('p', { a: 'One', b: 'Two' }, { a: 'Một', b: 'Hai' }, { b: 'hint' })).toEqual({
      'p.a': { en: 'One', vi: 'Một' }, 'p.b': { en: 'Two', vi: 'Hai', hint: 'hint' },
    });
  });

  it('reads English, Vietnamese, both, and the tooltip text', () => {
    expect(t('btn.save')).toBe('Save');
    expect(tVi('btn.save')).toBe('Lưu');
    expect(both('wiz.step', { n: 2, total: 4 })).toBe('Step 2/4 Bước 2/4');
    expect(tip('btn.save')).toBe('Save · Lưu');
    const hinted = Object.keys(DICT).find((key) => entry(key as Key).hint) as Key;
    expect(tip(hinted)).toContain(`: ${entry(hinted).hint}`);
  });

  it('tells a dictionary key from text a person typed', () => {
    expect(isKey('btn.close')).toBe(true);
    expect(isKey('Kho Bông Spa')).toBe(false);
    expect(isKey('toString')).toBe(false);
  });

  it('names a reopen by what it reopens', () => {
    expect(actionKey('reopen', 'rejected')).toBe('action.reopenRejected');
    expect(actionKey('reopen', 'closed')).toBe('action.reopenClosed');
    expect(actionKey('reopen', 'delivered')).toBe('action.reopen');
    expect(actionKey('approve', 'submitted')).toBe('action.approve');
  });
});

describe('<Bi>', () => {
  it('stacks English over Vietnamese with their own lang', () => {
    const html = renderToStaticMarkup(createElement(Bi, { k: 'btn.save' }));
    expect(html).toBe('<span class="bi"><span class="bi-en" lang="en">Save</span><span class="bi-vi" lang="vi">Lưu</span></span>');
  });

  it('fills each language, with separate Vietnamese values when given', () => {
    const html = renderToStaticMarkup(createElement(Bi, { k: 'wiz.prioIs', vars: { name: 'high' }, viVars: { name: 'cao' } }));
    expect(html).toContain('>Priority high<');
    expect(html).toContain('>Ưu tiên cao<');
  });

  it('carries the hint as the tooltip', () => {
    const hinted = Object.keys(DICT).find((key) => entry(key as Key).hint) as Key;
    expect(renderToStaticMarkup(createElement(Bi, { k: hinted }))).toContain('data-tip=');
  });

  it('renders plain text when both languages read the same', () => {
    expect(renderToStaticMarkup(createElement(Bi, { k: 'nav.chatShort' }))).toBe('Chat');
  });
});

/** A tiny element tree: enough of the DOM for reveal.ts without a browser. */
class FakeEl {
  readonly attrs = new Set<string>();
  readonly children: FakeEl[] = [];
  constructor(readonly kind: 'bi' | 'button' | 'plain', readonly parent: FakeEl | null = null) { parent?.children.push(this); }
  matches(selector: string) { return selector === '.bi' ? this.kind === 'bi' : this.kind === 'button'; }
  closest(selector: string): FakeEl | null {
    for (let el: FakeEl | null = this; el; el = el.parent) if (el.matches(selector)) return el;
    return null;
  }
  querySelectorAll(selector: string): FakeEl[] {
    return this.children.flatMap((child) => [...(child.matches(selector) ? [child] : []), ...child.querySelectorAll(selector)]);
  }
  setAttribute(name: string) { this.attrs.add(name); }
  removeAttribute(name: string) { this.attrs.delete(name); }
}

describe('touch reveal', () => {
  const listeners = new Map<string, (event: unknown) => void>();
  const tips: (unknown)[] = [];
  const root = {
    addEventListener: (type: string, fn: (event: unknown) => void) => listeners.set(type, fn),
    removeEventListener: (type: string) => listeners.delete(type),
    dispatchEvent: (event: CustomEvent) => { if (event.type === TIP_EVENT) tips.push(event.detail); return true; },
  };
  const fire = (type: string, event: Record<string, unknown>) => listeners.get(type)?.(event);
  const touch = (target: FakeEl, x = 0, y = 0) => fire('pointerdown', { pointerType: 'touch', target, clientX: x, clientY: y });
  let uninstall: () => void;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal('Element', FakeEl);
    listeners.clear();
    tips.length = 0;
    uninstall = installBilingualTouch(root as unknown as Document);
  });
  afterEach(() => { uninstall(); vi.unstubAllGlobals(); vi.useRealTimers(); });

  it('toggles a plain label on tap and hides it again after a while', () => {
    const label = new FakeEl('bi');
    touch(label);
    expect(label.attrs.has('data-reveal')).toBe(true);
    expect(tips.at(-1)).toBe(label);
    vi.advanceTimersByTime(SHOW_MS);
    expect(label.attrs.has('data-reveal')).toBe(false);
    expect(tips.at(-1)).toBeNull();
  });

  it('reveals a button only on a long press, and swallows the click that follows', () => {
    const button = new FakeEl('button');
    const label = new FakeEl('bi', button);
    touch(label);
    expect(label.attrs.has('data-reveal')).toBe(false);
    vi.advanceTimersByTime(HOLD_MS);
    expect(label.attrs.has('data-reveal')).toBe(true);
    const click = { preventDefault: vi.fn(), stopPropagation: vi.fn() };
    fire('click', click);
    expect(click.preventDefault).toHaveBeenCalled();
  });

  it('lets a short tap on a button through and cancels the press when the finger moves', () => {
    const button = new FakeEl('button');
    const label = new FakeEl('bi', button);
    touch(label, 0, 0);
    fire('pointermove', { clientX: 40, clientY: 0 });
    vi.advanceTimersByTime(HOLD_MS);
    expect(label.attrs.has('data-reveal')).toBe(false);
    const click = { preventDefault: vi.fn(), stopPropagation: vi.fn() };
    fire('click', click);
    expect(click.preventDefault).not.toHaveBeenCalled();
  });

  it('ignores the mouse', () => {
    const label = new FakeEl('bi');
    fire('pointerdown', { pointerType: 'mouse', target: label, clientX: 0, clientY: 0 });
    expect(label.attrs.size).toBe(0);
  });
});

describe('server-rendered pages', () => {
  it('pairs English and Vietnamese in one label', () => {
    expect(bi({ en: 'Save', vi: 'Lưu' })).toBe('<span class="bi" tabindex="0"><span class="en" lang="en">Save</span><span class="vi" lang="vi">Lưu</span></span>');
    expect(bi({ en: 'OK', vi: 'OK' })).toBe('OK');
  });

  it('shows English first with the Vietnamese ready on hover', async () => {
    const response = serverPage({ en: 'No access yet', vi: 'Chưa được cấp quyền' }, escapeHtml('<x>'), 403);
    expect(response.status).toBe(403);
    const html = await response.text();
    expect(html).toContain('<html lang="en">');
    expect(html).toContain('<title>No access yet</title>');
    expect(html).toContain('lang="vi">Chưa được cấp quyền<');
    expect(html).toContain('lang="vi">Đăng nhập bằng e-mail khác<');
    expect(html).toContain('&#60;x&#62;');
    expect(html).toMatch(/\.bi:is\(:hover/);
  });
});
