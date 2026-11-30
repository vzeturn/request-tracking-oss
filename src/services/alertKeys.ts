import type { ParsedAlert } from './alertHooks';

/**
 * Keys of a product alert (ADR 0046, ADR 0070; RT-0728).
 *
 * - The fingerprint is the row an alert lands on first: `signal:<key>` for the signal sweep (one row per project +
 *   signal, whatever the tenant or title, RT-0574), otherwise the title with digits masked plus the tenant. It is kept
 *   exactly as before, so rows filed before RT-0728 keep matching.
 * - The merge key is what several fingerprints of one cause share: alert kind + object + tenant. A fingerprint seen for
 *   the first time folds onto the newest row with the same merge key instead of opening a second row. The kind is the
 *   alert's own `kind:` (or `signal:`) line when it names one, otherwise the title normalised harder than the
 *   fingerprint (case, accents, punctuation, emoji, ids, hashes and times); the object is its `endpoint:`/`route:`/
 *   `module:`/... line, or the normalised title when a `kind:` line comes without one (one kind covers several causes).
 *   The tenant is compared exactly and is always part of the key, so two tenants never merge, and two kinds never
 *   merge. A title with no Latin letter left keeps the fingerprint as its key.
 */

/** "System_Health / No Backup" and "system_health/no_backup" are one signal. Empty when nothing usable is left. */
export const normalizeSignal = (raw: string): string =>
  raw.toLowerCase().replace(/\s*\/\s*/g, '/').trim().replace(/[\s-]+/g, '_').replace(/[^a-z0-9_/.]/g, '').replace(/^\/+|\/+$/g, '').slice(0, 100);

/** Same condition, same incident: counts and dates in the title do not make a new one. */
export const fingerprintOf = (a: ParsedAlert): string =>
  a.signal && normalizeSignal(a.signal) ? `signal:${normalizeSignal(a.signal)}` : `${a.title.toLowerCase().replace(/\d+/g, '#').replace(/\s+/g, ' ').trim()}|${a.tenant}`.slice(0, 300);

const KEY_MAX = 300;
/** Lines naming what kind of alert this is. */
const KIND_LINE = /^\s*(kind|signal)\s*[:=]\s*(.{1,120})$/i;
/** Lines naming the object the alert is about, in order of preference. */
const OBJECT_KEYS = ['endpoint', 'route', 'path', 'url', 'object', 'resource', 'module', 'component', 'service', 'worker', 'queue'] as const;
const OBJECT_LINE = new RegExp(`^\\s*(${OBJECT_KEYS.join('|')})\\s*[:=]\\s*(.{1,200})$`, 'i');

/**
 * Text with the parts that vary between repeats of one condition taken out: case, Vietnamese accents, numbers, ids
 * (uuids, hex hashes), times, punctuation and emoji. Idempotent over the fingerprint's own masking (lower case, digits
 * as "#"), so the key of a row filed before RT-0728 can be rebuilt from its fingerprint alone.
 */
export function looseText(raw: string): string {
  return raw.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/đ/g, 'd')
    .replace(/\d+/g, '#')
    // An id once its digits are masked: 6+ characters of hex letters, "#" and dashes (uuid, hash, request id; digit runs
    // shrink to one "#", so an 8-character hex id such as 7b1d22aa reads #b#d#aa).
    .replace(/[a-f#-]{6,}/g, (token) => (token.includes('#') ? '#' : token))
    // "#:#:#", "#.#", "#,#", "#-#-#": one number-like value (time, decimal, thousands, date).
    .replace(/#(?:[\s.,:-]*#)+/g, '#')
    .replace(/[^a-z#/_\s]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function lineValue(text: string, pattern: RegExp, order?: readonly string[]): string {
  const found = new Map<string, string>();
  for (const line of text.split('\n')) {
    const hit = pattern.exec(line);
    const key = hit?.[1]?.toLowerCase();
    if (key && !found.has(key)) found.set(key, hit![2]!.trim());
  }
  if (!order) return [...found.values()][0] ?? '';
  for (const key of order) if (found.has(key)) return found.get(key)!;
  return '';
}

/** The object part: a URL loses its query string (it may carry tokens), ids inside a route are masked. */
const objectPart = (text: string): string => looseText(lineValue(text, OBJECT_LINE, OBJECT_KEYS).replace(/\?.*$/, ''));

/** A title key that names something: with no Latin letter left (only numbers, emoji or another script) it cannot. */
const titleKey = (title: string): string => {
  const key = looseText(title);
  return /[a-z]/.test(key) ? key : '';
};

/**
 * Merge key of an alert: kind + object + tenant (see the module comment). A signal's key is its fingerprint. A `kind:`
 * line with no object line keeps the title key as the object, so two causes of one kind and tenant do not fold; a title
 * key that names nothing falls back to the fingerprint (the alert then only matches itself, as before RT-0728).
 */
export function mergeKeyOf(a: ParsedAlert): string {
  const fp = fingerprintOf(a);
  if (fp.startsWith('signal:')) return fp;
  const tenant = a.tenant.trim();
  const object = objectPart(a.text);
  const kind = lineValue(a.text, KIND_LINE);
  const named = kind ? looseText(kind).replace(/\s+/g, '_') : '';
  if (named && object) return `k:${named}|${object}|${tenant}`.slice(0, KEY_MAX);
  const title = titleKey(a.title);
  if (!title) return fp;
  return (named ? `k:${named}|title:${title}|${tenant}` : `t:${title}|${object}|${tenant}`).slice(0, KEY_MAX);
}

/**
 * Merge key of a row filed before RT-0728, rebuilt from its fingerprint (the alert text is not kept on the row): the
 * title form of mergeKeyOf with no object. A signal fingerprint, or a title that names nothing, is its own key.
 */
export function mergeKeyOfFingerprint(fp: string): string {
  if (fp.startsWith('signal:')) return fp;
  const cut = fp.lastIndexOf('|');
  const title = titleKey(cut >= 0 ? fp.slice(0, cut) : fp);
  const tenant = cut >= 0 ? fp.slice(cut + 1).trim() : '';
  return title ? `t:${title}||${tenant}`.slice(0, KEY_MAX) : fp;
}
