import type { ReactNode } from 'react';
import type { Priority, RequestType, Severity, State, TaskStatus } from '@shared';

/**
 * One stroke icon set (24 grid, 1.7 stroke) for navigation, statuses and attributes. Icons replace words only where
 * a tooltip and an accessible label carry the full meaning, so nothing is lost to people who cannot see the shape.
 */
const PATHS = {
  list: 'M8 6h12M8 12h12M8 18h12M4 6h.01M4 12h.01M4 18h.01',
  filter: 'M4 5h16l-6 7v6l-4 2v-8z',
  plus: 'M12 5v14M5 12h14',
  coins: 'M12 7c4.4 0 8-1.3 8-3s-3.6-3-8-3-8 1.3-8 3 3.6 3 8 3Zm-8-3v6c0 1.7 3.6 3 8 3s8-1.3 8-3V4m-16 6v6c0 1.7 3.6 3 8 3s8-1.3 8-3v-6',
  chart: 'M4 20V4m0 16h16M8 16v-5m4 5V8m4 8v-3m4 3V6',
  users: 'M16 19v-1.5a3.5 3.5 0 0 0-3.5-3.5h-5A3.5 3.5 0 0 0 4 17.5V19M10 10a3 3 0 1 0 0-6 3 3 0 0 0 0 6Zm10 9v-1.5a3.5 3.5 0 0 0-2.5-3.35M15.5 4.2a3 3 0 0 1 0 5.6',
  mic: 'M12 15a3 3 0 0 0 3-3V6a3 3 0 1 0-6 0v6a3 3 0 0 0 3 3Zm-6-3a6 6 0 0 0 12 0M12 18v3',
  doc: 'M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8l-5-5Zm0 0v5h5M9 13h6M9 17h4',
  user: 'M18 20a6 6 0 0 0-12 0M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8Z',
  clock: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18Zm0-13v4l3 2',
  calendar: 'M5 5h14a1 1 0 0 1 1 1v13a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1Zm-1 5h16M8 3v4m8-4v4',
  info: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18Zm0-10v5m0-8h.01',
  // statuses
  send: 'M21 3 10 14M21 3l-7 18-4-7-7-4 18-7Z',
  question: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18Zm-2.5-11.5a2.5 2.5 0 1 1 3.5 2.3c-.6.3-1 .9-1 1.6v.6m0 3h.01',
  approved: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18Zm-4-9 3 3 5-6',
  working: 'M12 3v3m0 12v3M3 12h3m12 0h3M5.6 5.6l2.1 2.1m8.6 8.6 2.1 2.1m0-12.8-2.1 2.1m-8.6 8.6-2.1 2.1',
  hourglass: 'M7 3h10M7 21h10M8 3v3.5a4 4 0 0 0 1.6 3.2L12 12l2.4-2.3A4 4 0 0 0 16 6.5V3M8 21v-3.5a4 4 0 0 1 1.6-3.2L12 12l2.4 2.3a4 4 0 0 1 1.6 3.2V21',
  box: 'M21 8 12 3 3 8m18 0v8l-9 5m9-13-9 5m0 8-9-5V8m9 13v-8M3 8l9 5',
  seal: 'm12 3 2.1 1.6 2.6-.2.8 2.5 2.2 1.4-.9 2.5.9 2.5-2.2 1.4-.8 2.5-2.6-.2L12 21l-2.1-1.6-2.6.2-.8-2.5-2.2-1.4.9-2.5-.9-2.5 2.2-1.4.8-2.5 2.6.2L12 3Zm-3 9 2 2 4-4',
  rejected: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18Zm3-12-6 6m0-6 6 6',
  slash: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18ZM5.6 5.6l12.8 12.8',
  // request types
  bug: 'M8 9V7a4 4 0 1 1 8 0v2M6 10h12v4a6 6 0 0 1-12 0v-4Zm6 0v10M3 13h3m12 0h3M4 19l2.5-2M20 19l-2.5-2M4 7l2.5 2M20 7l-2.5 2',
  sliders: 'M4 6h10m4 0h2M4 12h4m4 0h8M4 18h12m4 0h0M16 4v4M10 10v4M18 16v4',
  sparkle: 'M12 3l1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8L12 3Zm7 13 .8 2.2L22 19l-2.2.8L19 22l-.8-2.2L16 19l2.2-.8L19 16Z',
  layout: 'M4 4h16v16H4V4Zm0 5h16M9 9v11',
  report: 'M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8l-5-5Zm0 0v5h5M9 17v-3m3 3v-5m3 5v-2',
  plug: 'M9 7V3m6 4V3M7 7h10v4a5 5 0 0 1-10 0V7Zm5 9v5',
  database: 'M12 8c4.4 0 8-1.3 8-3s-3.6-3-8-3-8 1.3-8 3 3.6 3 8 3Zm8-3v14c0 1.7-3.6 3-8 3s-8-1.3-8-3V5m16 7c0 1.7-3.6 3-8 3s-8-1.3-8-3',
  chat: 'M21 12a8 8 0 0 1-11.8 7L4 20l1-4.6A8 8 0 1 1 21 12Z',
  // priority
  arrowDown: 'M12 5v14m-6-6 6 6 6-6',
  equal: 'M6 9h12M6 15h12',
  arrowUp: 'M12 19V5m-6 6 6-6 6 6',
  flame: 'M12 21c4 0 7-2.7 7-6.5 0-4.5-4-6.5-4.5-10.5-2.5 1.5-4 4-4 6.5-1.2-.6-2-1.8-2.2-3C6.5 9 5 11.4 5 14.5 5 18.3 8 21 12 21Z',
  // tasks
  circle: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18Z',
  halfCircle: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18Zm0-18v18',
  checkCircle: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18Zm-4-9 3 3 5-6',
  bell: 'M6 16V11a6 6 0 1 1 12 0v5l1.5 2h-15L6 16Zm4 4a2 2 0 0 0 4 0',
  share: 'M12 3v12M8 7l4-4 4 4M5 12v7a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-7',
  lock: 'M6 11h12v9H6v-9Zm2 0V8a4 4 0 1 1 8 0v3',
  monitor: 'M4 5h16v11H4V5Zm5 15h6m-3-4v4',
  tag: 'M3 12V4a1 1 0 0 1 1-1h8l9 9-9 9-9-9Zm5-4h.01',
  paperclip: 'm20 11.5-8.4 8.4a5 5 0 0 1-7.1-7.1l8.5-8.5a3.3 3.3 0 0 1 4.7 4.7l-8.5 8.5a1.7 1.7 0 0 1-2.4-2.4l7.8-7.8',
  // phone navigation sheet
  grid: 'M5 4h4a1 1 0 0 1 1 1v4a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1Zm10 0h4a1 1 0 0 1 1 1v4a1 1 0 0 1-1 1h-4a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1ZM5 14h4a1 1 0 0 1 1 1v4a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1v-4a1 1 0 0 1 1-1Zm10 0h4a1 1 0 0 1 1 1v4a1 1 0 0 1-1 1h-4a1 1 0 0 1-1-1v-4a1 1 0 0 1 1-1Z',
  close: 'M6 6l12 12M18 6 6 18',
  chevronRight: 'm9 6 6 6-6 6',
  chevronDown: 'm6 9 6 6 6-6',
  chevronUp: 'm6 15 6-6 6 6',
  // floating assistant launcher: a friendly bot face with an antenna
  assistant: 'M7 8.5h10a3 3 0 0 1 3 3V16a3 3 0 0 1-3 3H7a3 3 0 0 1-3-3v-4.5a3 3 0 0 1 3-3ZM12 8.5V5.5M12 4h.01M9 13v1M15 13v1M9.5 16.2c1.4.9 3.6.9 5 0M2.5 12.5v2M21.5 12.5v2',
  logout: 'M15 4h3a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2h-3M10 17l-5-5 5-5M5 12h11',
} as const;
export type IconName = keyof typeof PATHS;

interface IconProps { name: IconName; size?: number; className?: string }
export function Icon({ name, size = 18, className }: IconProps) {
  return (
    <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      <path d={PATHS[name]} />
    </svg>
  );
}

/** One shape per state; the colour says who acts next (see hoian.css `.pill.by-*`). */
export const STATE_ICON: Record<State, IconName> = {
  review: 'send', needs_info: 'question',
  queued: 'approved', working: 'working', wait_owner: 'user', wait_partner: 'chat', wait_hub: 'plug', scheduled: 'calendar',
  checking: 'box',
  done: 'seal', rejected: 'rejected', cancelled: 'slash',
};
export const TYPE_ICON: Record<RequestType, IconName> = {
  bug: 'bug', change: 'sliders', feature: 'sparkle', ui: 'layout', report: 'report', integration: 'plug', data: 'database', question: 'chat',
};
export const PRIORITY_ICON: Record<Priority, IconName> = { low: 'arrowDown', normal: 'equal', high: 'arrowUp', urgent: 'flame' };
export const SEVERITY_ICON: Record<Severity, IconName> = { minor: 'info', major: 'info', critical: 'flame', blocker: 'lock' };
export const TASK_ICON: Record<TaskStatus, IconName> = { todo: 'circle', doing: 'halfCircle', done: 'checkCircle', cancelled: 'slash' };

interface TipProps { tip: string; children: ReactNode; className?: string; focusable?: boolean; side?: 'start' | 'end' }
/**
 * A tooltip that also names the element for screen readers. `focusable` lets keyboard and touch users open it; leave it
 * off inside links and buttons (the tip then shows on hover, and the label still reaches assistive technology).
 */
export function Tip({ tip, children, className = '', focusable = false, side }: TipProps) {
  return (
    <span className={`tip ${className}`.trim()} data-tip={tip} data-side={side} role="img" aria-label={tip} tabIndex={focusable ? 0 : undefined}>
      {children}
    </span>
  );
}
