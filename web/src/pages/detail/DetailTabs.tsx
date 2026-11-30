import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import type { RequestDetail } from '@shared';
import { Icon, type IconName } from '../../components/Icon';
import { Bi } from '../../i18n/Bi';
import { both, type Key } from '../../i18n';

export type TabId = 'timeline' | 'content' | 'tasks' | 'files' | 'notes';
export interface Tab { id: TabId; label: Key; icon: IconName; count?: string; panel: ReactNode }

/** Shareable anchors per tab; "#reply" (the banners' "answer here" link) opens the timeline at its composer. */
const HASH: Record<TabId, string> = { timeline: 'dong-thoi-gian', content: 'noi-dung', tasks: 'cong-viec', files: 'tep', notes: 'ghi-chu-dong' };

function fromHash(hash: string): TabId | null {
  const key = hash.replace(/^#/, '');
  if (key === 'reply') return 'timeline';
  return (Object.keys(HASH) as TabId[]).find((id) => HASH[id] === key) ?? null;
}

/** A request waiting for approval is read first; anything further along is followed on its timeline. */
export const defaultTab = (r: RequestDetail): TabId => (r.status === 'submitted' ? 'content' : 'timeline');

function focusComposer(): void {
  requestAnimationFrame(() => {
    const box = document.querySelector<HTMLTextAreaElement>('.tl-card .composer textarea');
    box?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    box?.focus({ preventScroll: true });
  });
}

/**
 * The request's working area as one card with tabs, so the page fits on a screen or two instead of a long scroll.
 * Every panel stays mounted (a half-written reply survives switching tabs); only the chosen one is shown.
 */
export function DetailTabs({ tabs, initial }: { tabs: Tab[]; initial: TabId }) {
  const [active, setActive] = useState<TabId>(() => fromHash(location.hash) ?? initial);
  const refs = useRef(new Map<TabId, HTMLButtonElement>());

  useEffect(() => {
    if (location.hash === '#reply') focusComposer();
    const onHash = () => {
      const id = fromHash(location.hash);
      if (!id) return;
      setActive(id);
      if (location.hash === '#reply') focusComposer();
    };
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);

  const choose = (id: TabId) => {
    setActive(id);
    history.replaceState(null, '', `#${HASH[id]}`);
  };
  const onKey = (e: KeyboardEvent<HTMLDivElement>) => {
    const step = e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0;
    if (!step && e.key !== 'Home' && e.key !== 'End') return;
    e.preventDefault();
    const at = tabs.findIndex((tab) => tab.id === active);
    const next = e.key === 'Home' ? 0 : e.key === 'End' ? tabs.length - 1 : (at + step + tabs.length) % tabs.length;
    const id = tabs[next]!.id;
    choose(id);
    refs.current.get(id)?.focus();
  };

  return (
    <div className="dtabs">
      <div className="dtabs-bar" role="tablist" aria-label={both('d.tabs')} onKeyDown={onKey}>
        {tabs.map((tab) => (
          <button
            key={tab.id} ref={(el) => { if (el) refs.current.set(tab.id, el); }} type="button" role="tab"
            id={`tab-${tab.id}`} aria-controls={`panel-${tab.id}`} aria-selected={active === tab.id} tabIndex={active === tab.id ? 0 : -1}
            className="dtab" onClick={() => choose(tab.id)}
          >
            <Icon name={tab.icon} size={14} /><Bi k={tab.label} />{tab.count && <span className="dtab-count num">{tab.count}</span>}
          </button>
        ))}
      </div>
      {tabs.map((tab) => (
        <div key={tab.id} role="tabpanel" id={`panel-${tab.id}`} aria-labelledby={`tab-${tab.id}`} hidden={active !== tab.id} className="dtabs-panel">
          {tab.panel}
        </div>
      ))}
    </div>
  );
}
