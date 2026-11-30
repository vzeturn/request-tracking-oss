import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { createPortal } from 'react-dom';
import { useNavigate } from 'react-router-dom';
import { requestCode } from '@shared';
import { Icon } from './Icon';
import type { NavItem } from './nav/items';
import './CommandPalette.css';
import { Bi } from '../i18n/Bi';
import { both, t, tVi, type Key, type Vars } from '../i18n';

/** Strips case and diacritics so "chi phi" finds "Chi phí" and "dong" finds "Đồng". */
const fold = (text: string): string => text.normalize('NFD').replace(/\p{M}/gu, '').replace(/đ/gi, 'd').toLowerCase().trim();

interface Command { id: string; label: Key; vars?: Vars; hint: Key; to: string }

/** Largest request number the palette jumps to by code. */
const MAX_CODE = 9_999_999;

/** The palette's commands for a typed text: a request by code, the pages that match, and "Tìm: …" in the list. Pure. */
export function commandsFor(text: string, pages: readonly NavItem[]): Command[] {
  const query = text.trim();
  const found: Command[] = [];
  const code = /^(?:rt-?)?(\d{1,7})$/i.exec(query)?.[1];
  if (code && Number(code) > 0 && Number(code) <= MAX_CODE) {
    const id = Number(code);
    found.push({ id: `code:${id}`, label: 'palette.open', vars: { code: requestCode(id) }, hint: 'palette.goRequest', to: `/r/${id}` });
  }
  const folded = fold(query);
  for (const page of pages) {
    const names = [t(page.label), tVi(page.label), t(page.short), tVi(page.short)];
    if (folded === '' || names.some((name) => fold(name).includes(folded))) {
      found.push({ id: `page:${page.to}`, label: page.label, hint: 'palette.page', to: page.to });
    }
  }
  if (query.length >= 2) found.push({ id: 'search', label: 'palette.search', vars: { q: query }, hint: 'palette.searchHint', to: `/?ask=${encodeURIComponent(query)}` });
  return found;
}

/** Ctrl+K / ⌘K opens the palette from anywhere (also while typing in a field). */
export function usePaletteShortcut(open: () => void): void {
  const latest = useRef(open);
  latest.current = open;
  useEffect(() => {
    const onKey = (event: globalThis.KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && !event.altKey && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        latest.current();
      }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, []);
}

export const isMac = (): boolean => typeof navigator !== 'undefined' && /mac|iphone|ipad/i.test(navigator.platform || navigator.userAgent);

/** The visible entry point in the side rail. */
export function PaletteButton({ onOpen }: { onOpen: () => void }) {
  return (
    <button type="button" className="palette-btn" onClick={onOpen} aria-haspopup="dialog" aria-label={both('aria.paletteOpen')} data-testid="palette-open">
      <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true"><circle cx="11" cy="11" r="7" /><path d="m20 20-3.5-3.5" /></svg>
      <span className="palette-btn-label"><Bi k="nav.quickFind" /></span>
      <kbd className="palette-kbd" aria-hidden="true">{isMac() ? '⌘K' : 'Ctrl K'}</kbd>
    </button>
  );
}

/**
 * Command palette (RT-0518 A4): type a request code to open it, a page name to go there, or any words to search the list
 * by meaning. Works without the AI: the AI only runs after "Tìm: …" opens the list. Arrow keys move, Enter runs, Esc
 * closes, Tab stays inside, and focus returns to what opened it.
 */
export function CommandPalette({ pages, onClose }: { pages: readonly NavItem[]; onClose: () => void }) {
  const navigate = useNavigate();
  const [text, setText] = useState('');
  const [active, setActive] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  const listId = useId();
  const commands = useMemo(() => commandsFor(text, pages), [text, pages]);
  const at = Math.min(active, Math.max(commands.length - 1, 0));
  useEffect(() => {
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    input.current?.focus();
    return () => opener?.focus();
  }, []);
  useEffect(() => {
    document.getElementById(`${listId}-${at}`)?.scrollIntoView?.({ block: 'nearest' });
  }, [at, listId]);
  const run = (command: Command | undefined) => {
    if (!command) return;
    onClose();
    navigate(command.to);
  };
  const onKey = (event: KeyboardEvent) => {
    if (event.key === 'Escape') { event.preventDefault(); onClose(); }
    else if (event.key === 'ArrowDown') { event.preventDefault(); setActive(commands.length ? (at + 1) % commands.length : 0); }
    else if (event.key === 'ArrowUp') { event.preventDefault(); setActive(commands.length ? (at - 1 + commands.length) % commands.length : 0); }
    else if (event.key === 'Home' && event.ctrlKey) { event.preventDefault(); setActive(0); }
    else if (event.key === 'Enter') { event.preventDefault(); run(commands[at]); }
    else if (event.key === 'Tab') event.preventDefault(); // the input is the only stop: focus stays in the palette
  };
  return createPortal(
    <div className="palette-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}>
      <div className="palette" role="dialog" aria-modal="true" aria-label={both('aria.palette')} onKeyDown={onKey} data-testid="palette">
        <div className="palette-field">
          <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true"><circle cx="11" cy="11" r="7" /><path d="m20 20-3.5-3.5" /></svg>
          <input
            ref={input} className="palette-input" type="text" value={text} placeholder={t('palette.placeholder')}
            role="combobox" aria-expanded="true" aria-controls={listId} aria-autocomplete="list" aria-label={both('aria.paletteInput')}
            aria-activedescendant={commands.length ? `${listId}-${at}` : undefined} autoComplete="off" spellCheck={false}
            onChange={(event) => { setText(event.target.value); setActive(0); }}
          />
          <kbd className="palette-kbd" aria-hidden="true">Esc</kbd>
        </div>
        <ul className="palette-list" role="listbox" id={listId} aria-label={both('aria.commands')}>
          {commands.map((command, i) => (
            <li
              key={command.id} id={`${listId}-${i}`} role="option" aria-selected={i === at} className={`palette-item${i === at ? ' on' : ''}`}
              onMouseMove={() => setActive(i)} onMouseDown={(event) => event.preventDefault()} onClick={() => run(command)}
            >
              <span className="palette-item-label">{command.id === 'search' && <Icon name="sparkle" size={14} />}<Bi k={command.label} vars={command.vars} /></span>
              <span className="palette-item-hint muted small"><Bi k={command.hint} /></span>
            </li>
          ))}
          {commands.length === 0 && <li className="palette-empty muted small" role="presentation"><Bi k="palette.none" /></li>}
        </ul>
        <p className="palette-foot muted small" aria-hidden="true"><kbd>↑</kbd><kbd>↓</kbd> select · <kbd>Enter</kbd> open · <kbd>Esc</kbd> close</p>
      </div>
    </div>,
    document.body,
  );
}
