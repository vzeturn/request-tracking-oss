import type { Actor } from '../env';

/** What the browser sends when a page crashes (web/src/components/ErrorBoundary.tsx). */
export interface ClientErrorReport {
  event: 'client_error';
  id: string;
  role: Actor['kind'];
  page: string;
  message: string;
  stack: string;
  component: string;
  release: string;
}

const LIMIT_PER_MINUTE = 10;
const seen = new Map<string, { minute: number; count: number }>();

const text = (value: unknown, max: number): string => (typeof value === 'string' ? value : '').slice(0, max);
/** E-mail addresses and long digit runs (phone numbers, ids of people) never reach the log. */
const scrub = (value: string): string =>
  value.replace(/[\w.+-]+@[\w-]+(\.[\w-]+)+/g, '<email>').replace(/\d{8,}/g, '<number>');
/** The route only: query strings can carry search words a person typed. */
const pageOf = (value: unknown): string => text(value, 200).split(/[?#]/)[0]!.replace(/[^\w\-/.:]/g, '');

/**
 * Turns one browser crash report into a structured log line, or null when this person already sent their share this
 * minute (a render loop must not flood the log). Who sent it is kept as a role, not an address.
 */
export function clientErrorReport(actor: Actor, body: Record<string, unknown>, now = Date.now()): ClientErrorReport | null {
  const minute = Math.floor(now / 60_000);
  const slot = seen.get(actor.id);
  const count = slot && slot.minute === minute ? slot.count + 1 : 1;
  seen.set(actor.id, { minute, count });
  if (seen.size > 5000) seen.clear();
  if (count > LIMIT_PER_MINUTE) return null;
  return {
    event: 'client_error',
    id: text(body.id, 40).replace(/[^\w-]/g, '') || crypto.randomUUID(),
    role: actor.kind,
    page: pageOf(body.page),
    message: scrub(text(body.message, 500)),
    stack: scrub(text(body.stack, 2000)),
    component: scrub(text(body.component, 1000)),
    release: text(body.release, 40),
  };
}
