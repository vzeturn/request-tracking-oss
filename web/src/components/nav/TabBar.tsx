import { useCallback, useEffect, useRef, useState } from 'react';
import { NavLink, useLocation } from 'react-router-dom';
import type { Me } from '../../api';
import { Icon } from '../Icon';
import { ThemeToggle } from '../Theme';
import { isAt, splitForPhone, type NavItem } from './items';
import { Bi } from '../../i18n/Bi';
import { both, t, type Key } from '../../i18n';

type Props = { me: Me; items: NavItem[]; roleLabel: Key };
/** The centre tab: new requests are collected by the AI chat (RT-1690). */
const CREATE = '/chat';

/** Phone navigation: four one-word tabs plus "More", which opens a bottom sheet with the rest and the account. */
export function TabBar({ me, items, roleLabel }: Props) {
  const { pathname } = useLocation();
  const [open, setOpen] = useState(false);
  const { primary, more } = splitForPhone(items);
  const moreActive = more.some((item) => isAt(item, pathname));
  const close = useCallback(() => setOpen(false), []);

  // Any navigation closes the sheet, whichever link started it.
  useEffect(() => { setOpen(false); }, [pathname]);

  return (
    <>
      <nav className="tabbar" aria-label={both('aria.mainNav')}>
        {primary.map((item) => (
          <NavLink key={item.to} to={item.to} end={item.end} className={`tab${item.to === CREATE ? ' tab-create' : ''}`} aria-label={t(item.label)}>
            <span className="tab-ic"><Icon name={item.icon} size={item.to === CREATE ? 22 : 20} /></span>
            <span className="tab-label" aria-hidden="true"><Bi k={item.short} /></span>
          </NavLink>
        ))}
        <button type="button" className={`tab${moreActive ? ' active' : ''}`} aria-haspopup="dialog" aria-expanded={open} onClick={() => setOpen(true)}>
          <span className="tab-ic"><Icon name="grid" size={20} /></span>
          <span className="tab-label"><Bi k="nav.more" /></span>
        </button>
      </nav>
      {open && <MoreSheet me={me} items={more} roleLabel={roleLabel} onClose={close} />}
    </>
  );
}

type SheetProps = { me: Me; items: NavItem[]; roleLabel: Key; onClose: () => void };

function MoreSheet({ me, items, roleLabel, onClose }: SheetProps) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape') onClose(); };
    document.addEventListener('keydown', onKey);
    ref.current?.querySelector<HTMLElement>('a, button')?.focus();
    return () => { document.removeEventListener('keydown', onKey); opener?.focus(); };
  }, [onClose]);
  return (
    <div className="sheet-layer">
      <button type="button" className="sheet-scrim" aria-label={both('btn.close')} tabIndex={-1} onClick={onClose} />
      <div className="sheet" role="dialog" aria-modal="true" aria-label={t('nav.more')} ref={ref}>
        <div className="sheet-grip" aria-hidden="true" />
        <div className="sheet-who">
          <div className="sheet-avatar" aria-hidden="true"><Icon name="user" size={20} /></div>
          <div className="grow">
            <div className="who">{me.user.name}</div>
            <div className="mail"><Bi k={roleLabel} /> · {me.user.email}</div>
          </div>
          <button type="button" className="icon-btn" aria-label={both('btn.close')} onClick={onClose}><Icon name="close" size={20} /></button>
        </div>
        {items.length > 0 && (
          <nav className="sheet-links" aria-label="Trang khác">
            {items.map((item) => (
              <NavLink key={item.to} to={item.to} end={item.end}>
                <span className="sheet-ic"><Icon name={item.icon} size={20} /></span>
                <span className="grow"><Bi k={item.label} /></span>
                <Icon name="chevronRight" size={18} className="sheet-chev" />
              </NavLink>
            ))}
          </nav>
        )}
        <div className="sheet-foot">
          <ThemeToggle />
          <a className="btn ghost" href="/logout"><Icon name="logout" size={18} /><Bi k="nav.logout" /></a>
        </div>
      </div>
    </div>
  );
}
