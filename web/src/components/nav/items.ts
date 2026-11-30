import type { Me } from '../../api';
import type { IconName } from '../Icon';
import type { Key } from '../../i18n';

export interface NavItem {
  to: string;
  icon: IconName;
  /** Full label (dictionary key) for the desktop rail and the phone "More" sheet. */
  label: Key;
  /** One-word label (dictionary key) for the phone tab bar. */
  short: Key;
  end?: boolean;
}

/**
 * Every page the signed-in person may open, in rail order. This is the single place role gating for navigation
 * lives, so the desktop rail and the phone tab bar can never disagree about who sees what.
 */
export function navItems(me: Me): NavItem[] {
  const { role } = me.user;
  const items: (NavItem | false)[] = [
    { to: '/', icon: 'list', label: 'nav.requests', short: 'nav.requests', end: true },
    role !== 'viewer' && { to: '/new', icon: 'plus', label: 'nav.new', short: 'nav.newShort' },
    role !== 'viewer' && { to: '/chat', icon: 'chat', label: 'nav.chat', short: 'nav.chatShort' },
    me.billing && { to: '/costs', icon: 'coins', label: 'nav.costs', short: 'nav.costs' },
    { to: '/metrics', icon: 'chart', label: 'nav.metrics', short: 'nav.metrics' },
    role !== 'viewer' && { to: '/customers', icon: 'tag', label: 'nav.customers', short: 'nav.customersShort' },
    role === 'owner' && { to: '/roadmap', icon: 'sparkle', label: 'nav.roadmap', short: 'nav.roadmap' },
    role === 'owner' && { to: '/machines', icon: 'monitor', label: 'nav.machines', short: 'nav.machines' },
    role === 'owner' && { to: '/acceptance', icon: 'checkCircle', label: 'nav.acceptance', short: 'nav.acceptance' },
    { to: '/library', icon: 'box', label: 'nav.library', short: 'nav.libraryShort' },
    { to: '/app', icon: 'bell', label: 'nav.app', short: 'nav.appShort' },
    { to: '/privacy', icon: 'lock', label: 'nav.privacy', short: 'nav.privacyShort' },
    role === 'owner' && { to: '/admin', icon: 'users', label: 'nav.admin', short: 'nav.admin' },
  ];
  return items.filter((item): item is NavItem => item !== false);
}

/**
 * Phone tab bar: at most four destinations plus "Thêm". Requests, create (centre), library and the one page the
 * role uses most (admin for the owner, otherwise costs when billed, otherwise metrics); the rest go to the sheet.
 */
export function splitForPhone(items: NavItem[]): { primary: NavItem[]; more: NavItem[] } {
  const find = (to: string): NavItem | undefined => items.find((item) => item.to === to);
  const slot = find('/admin') ?? find('/costs') ?? find('/metrics');
  // With "Thêm" appended, create sits in the middle of five.
  const primary = [find('/'), find('/library'), find('/new'), slot].filter((item): item is NavItem => !!item);
  const more = items.filter((item) => !primary.includes(item));
  return { primary, more };
}

/** True when the path belongs to the item (nested routes such as /costs/2026-11 or /library/x count). */
export function isAt(item: NavItem, pathname: string): boolean {
  if (item.end || item.to === '/') return pathname === item.to;
  return pathname === item.to || pathname.startsWith(`${item.to}/`);
}
