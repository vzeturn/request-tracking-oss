import { normalizeSignal } from './alertKeys';

/**
 * Error signals out of Fly log lines (RT-1012, ADR 0070 amendment). Pure: no I/O. A line is a signal when its level is
 * error, it records an HTTP 5xx, or it names a reason the owner listed in `log_sweep_reasons` (none by default). Signals of
 * one app + route (or code) + reason share one stable key, so a repeating error is one incident, not a flood.
 */

export interface LogLine { timestamp: string; level: string; message: string }
export interface LogSignal {
  /** `logs/<app>/<route-or-code>/<reason>`, already normalised: the fingerprint the alert path dedupes on. */
  key: string;
  app: string;
  route: string;
  reason: string;
  status: number;
  count: number;
  tenant: string;
  firstAt: string;
  lastAt: string;
  /** Exception class names seen (validated identifiers). The log text itself is never copied into a request. */
  classes: string[];
}

/** Reasons that open a request even when the line itself is not logged as an error. */
/** None by default (RT-1091): the designed 503 refusals of an agent tenant are logged at info and must not open a request per hit. */
export const DEFAULT_REASONS: readonly string[] = [];
const ERROR_LEVELS = new Set(['error', 'err', 'critical', 'fatal', 'panic', 'alert', 'emerg']);
const MAX_CLASSES = 3;
const ISO_TIME = /^(?:19|20)\d\d-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?(?:Z|[+-]\d\d:\d\d)$/;

const slug = (raw: string, max: number): string => normalizeSignal(raw).replace(/\//g, '.').slice(0, max).replace(/^[._]+|[._]+$/g, '');

/** Reasons and codes are identifiers (UPPER_SNAKE); anything else in those fields may carry free text or personal data. */
const IDENT = /^[A-Z][A-Z0-9_]{2,40}$/;
const digits = (v: string): number => v.match(/\d/g)?.length ?? 0;
/** Identifiers with 7+ digits look like phone or card numbers: dropped, like the tenant rule. */
const ident = (v: string): string => (IDENT.test(v) && digits(v) < 7 ? v : '');
/** Plain-text reasons and codes are accepted only from this list (plus the owner's `log_sweep_reasons`): free text may be attacker-chosen. */
export const KNOWN_REASONS = ['AGENT_TENANT_UNSUPPORTED', 'DB_NOT_CONFIGURED'];
/** A tenant is a short code; an email or free text in that field is dropped. */
const tenantOf = (v: string): string => (/^[A-Za-z0-9_-]{2,40}$/.test(v) && digits(v) < 8 ? v : '');
/** The only free-text-derived value a request may carry: an exception class or error code, nothing else of the message. */
const CLASS_NAME = /^[A-Za-z][A-Za-z0-9_.]{2,60}$/;
const classOf = (text: string): string => {
  const name = /(?<![A-Za-z0-9_.@-])([A-Za-z][A-Za-z0-9_.]{2,60}(?:Exception|Error))(?![A-Za-z0-9_@-]|\.[A-Za-z0-9])/.exec(text)?.[1] ?? '';
  return CLASS_NAME.test(name) && !name.includes('..') && !name.includes('@') && !/\d{4}/.test(name) ? name : '';
};
/** Free-form component names (logger, module) may only be short slugs. */
const component = (v: string): string => (/^[A-Za-z0-9_.-]{1,40}$/.test(v) && digits(v) < 7 ? v : '');

/**
 * Second layer only (RT-1012 review): requests are built from whitelisted fields, never from raw log text. This masks
 * whatever free text is left (the title, the fetch error): credentials, DSN passwords, emails, IP addresses, cookies,
 * and digit runs of 8 or more (phones), keeping ISO dates and times.
 */
export function maskPii(text: string): string {
  const keep: string[] = [];
  const stash = (m: string): string => `\u0001${keep.push(m) - 1}\u0001`;
  return text
    .replace(/\b((?:proxy-)?authorization|set-cookie|cookie)(["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\n]*)/gi, '$1$2[hidden]')
    .replace(/\b(Bearer|Basic|FlyV1|Token)\s+[A-Za-z0-9._~+/=,-]{6,}/g, '$1 [hidden]')
    .replace(/(:\/\/)[^\s/]*@/g, '$1[hidden]@')
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/g, '[email]')
    .replace(/\b\d{1,3}(?:\.\d{1,3}){3}\b/g, '[ip]')
    .replace(/(?<![\w:])(?:[0-9a-f]{1,4}:){7}[0-9a-f]{1,4}(?![\w:])/gi, '[ip]')
    .replace(/(?<![\w:])(?:[0-9a-f]{1,4}:){0,6}[0-9a-f]{0,4}::(?:[0-9a-f]{1,4}:){0,6}[0-9a-f]{0,4}(?![\w:])/gi, (m) => (m.length > 2 ? '[ip]' : m))
    // ISO dates and times are kept: they are not numbers a person owns.
    .replace(/(?:19|20)\d\d-\d\d-\d\d(?:[T ]\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:?\d\d)?)?|\b\d\d:\d\d:\d\d(?:\.\d+)?\b/g, stash)
    .replace(/(?<!\d)\+?\d(?:[\s().-]?\d){7,}(?!\d)/g, '[number]')
    .replace(/\u0001(\d+)\u0001/g, (_m, i: string) => keep[Number(i)]!);
}

/** Level words at the start of a line: Fly may tag app stdout as info while the app says it is an error. */
const TEXT_ERROR = /^\s*(?:\d{4}-\d\d-\d\d[T ][\d:.]+Z?\s+)?(?:\[?(?:error|err|fatal|critical|panic)\]?(?![A-Za-z0-9_])|fail(?:ed)?:|unhandled exception)/i;

const field = (o: Record<string, unknown>, names: string[]): string => {
  for (const n of names) {
    const v = o[n];
    if (typeof v === 'string' && v.trim()) return v.trim();
    if (typeof v === 'number') return String(v);
  }
  return '';
};

function jsonOf(message: string): Record<string, unknown> | null {
  const t = message.trim();
  if (!t.startsWith('{')) return null;
  try {
    const v = JSON.parse(t) as unknown;
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null; // not JSON after all: the line is read as plain text
  }
}

/** Collections whose next path segment is a person or a credential (RT-1012 review): masked whatever it looks like. */
const PERSONAL_COLLECTIONS = new Set(['guests', 'guest', 'users', 'user', 'customers', 'customer', 'members', 'member', 'profile', 'reset-password', 'token']);

/**
 * Words of the PMS API that may stay in a route. Any other segment (a name, an id, a typo, a secret) becomes `_id`, so a
 * route never carries text a person or an attacker chose; two unknown nouns therefore share one key (RT-1012 review).
 */
const ROUTE_WORDS = new Set((
  'api auth login logout oauth callback folio folios room rooms reservation reservations booking bookings guest guests user users staff customer customers ' +
  'member members profile reset-password token tokens payment payments pay invoice invoices order orders item items tenant tenants agent agents sync health ' +
  'status report reports export import post posting charge charges checkin checkout available availability rate rates hotel hotels branch branches setting ' +
  'settings config search list create update delete cancel confirm webhook webhooks hooks audit shift shifts account accounts ledger cashier pos menu ' +
  'product products inventory stock purchase purchases supplier suppliers event events notification notifications job jobs queue file files upload ' +
  'download document documents ops admin internal public me session sessions night housekeeping maintenance'
).split(' '));
const knownWord = (s: string): boolean => ROUTE_WORDS.has(s) || /^v\d{1,2}$/.test(s);

/** "/api/folios/123?x=1" and "/api/folios/456" are one route: query and `;`/`=` parameters cut, anything but a known word becomes `_id`. */
export function routeOf(raw: string, method = ''): string {
  const path = raw.replace(/^[a-z]+:\/\/[^/]+/i, '').split(/[?#]/)[0] ?? '';
  let after = false; // the segment after a collection noun names a person or a secret
  const segments = path.split('/').map((s) => s.split(/[;=]/)[0] ?? '').filter(Boolean).map((s) => {
    const masked = after || !knownWord(s);
    after = PERSONAL_COLLECTIONS.has(s);
    return masked ? '_id' : s;
  });
  const route = segments.join('/').slice(0, 80);
  // The method comes from the log: only a real HTTP verb is kept, never free text.
  const verb = /^(get|post|put|patch|delete|head|options)$/i.test(method) ? method.toLowerCase() : '';
  return route ? (verb ? `${verb}/${route}` : route) : '';
}

/** An HTTP status is an integer in 100..599; anything else (a number someone logged) is 0. */
const statusOf = (n: number): number => (Number.isInteger(n) && n >= 100 && n <= 599 ? n : 0);

interface Parsed { route: string; reason: string; status: number; tenant: string; level: string; cls: string }

function parse(line: LogLine, reasons: readonly string[]): Parsed {
  const known = [...new Set([...KNOWN_REASONS, ...reasons])];
  const json = jsonOf(line.message);
  const text = line.message;
  let level = line.level.toLowerCase();
  let status = 0;
  let route = '';
  let reason = '';
  let tenant = '';
  let code = '';
  let where = '';
  if (json) {
    level = (field(json, ['level', 'severity', 'lvl']) || level).toLowerCase();
    const s = Number(field(json, ['status', 'statusCode', 'status_code', 'httpStatus']));
    status = statusOf(s);
    route = routeOf(field(json, ['route', 'path', 'url', 'endpoint']), field(json, ['method']));
    reason = ident(field(json, ['reason']));
    code = ident(field(json, ['code', 'error_code']));
    where = component(field(json, ['logger', 'module', 'component']));
    tenant = tenantOf(field(json, ['tenant', 'tenant_id', 'tenantId']));
  }
  if (!status && !json) status = Number(/\b(?:status|statusCode|http)[=: "]+(5\d\d)\b/i.exec(text)?.[1] ?? /\b(?:GET|POST|PUT|PATCH|DELETE)\s+\/\S*\s+\D{0,12}\b(5\d\d)\b/.exec(text)?.[1] ?? 0);
  if (!route) {
    const m = /\b(GET|POST|PUT|PATCH|DELETE)\s+(\/\S*)/.exec(text);
    if (m) route = routeOf(m[2]!, m[1]!);
  }
  if (!reason) reason = known.find((r) => text.includes(r)) ?? '';
  if (!code) { const c = /\b(?:code|error_code)["']?\s*[:=]\s*["']?([A-Z][A-Z0-9_]{2,40})\b/.exec(text)?.[1] ?? ''; code = known.includes(c) ? c : ''; }
  if (TEXT_ERROR.test(json ? '' : text) && !ERROR_LEVELS.has(level)) level = 'error';
  if (!tenant) tenant = tenantOf(/\btenant(?:_id|Id)?["']?\s*[:=]\s*["']?([^\s"',;}]{1,80})/.exec(text)?.[1] ?? '');
  status = statusOf(status);
  return { route: route || (code ? `code.${code}` : where ? `src.${where}` : ''), reason, status, tenant, level, cls: classOf(text) };
}

/** Key parts keep only [a-z0-9_./-] and lose any run of 7+ digits (phones, cards): nothing a person typed survives in a fingerprint. */
export const part = (raw: string, max: number): string => slug(raw, max).replace(/\d{7,}/g, '').replace(/[^a-z0-9_./-]/g, '').replace(/^[._]+|[._]+$/g, '');

/** The stable key: app + route (or code) + reason (or status, else "error"). Parts are capped so the key stays under 100 characters. */
export function signalKey(app: string, p: Pick<Parsed, 'route' | 'reason' | 'status'>): string {
  const what = p.reason ? part(p.reason, 24) || 'reason' : p.status ? `http_${p.status}` : 'error';
  return `logs/${part(app, 28) || 'app'}/${part(p.route, 36) || 'unknown'}/${what}`;
}

/** Groups the error lines of one app into signals, most frequent first. Lines at or before `after` (ISO) were already seen. */
export function extractSignals(app: string, lines: readonly LogLine[], reasons: readonly string[] = DEFAULT_REASONS, after = ''): LogSignal[] {
  const byKey = new Map<string, LogSignal>();
  for (const line of lines) {
    if (!ISO_TIME.test(line.timestamp)) continue; // the timestamp goes into the request text: only a real ISO time
    if (after && line.timestamp <= after) continue;
    const p = parse(line, reasons);
    const server = p.status >= 500 && p.status <= 599;
    if (!ERROR_LEVELS.has(p.level) && !server && !p.reason) continue;
    // A reason only counts when it is one the owner listed or the line is an error anyway; "reason: ok" is not a signal.
    if (p.reason && !ERROR_LEVELS.has(p.level) && !server && !reasons.includes(p.reason)) continue;
    const key = signalKey(app, p);
    const seen = byKey.get(key);
    if (!seen) {
      byKey.set(key, { key, app, route: p.route, reason: p.reason, status: p.status, count: 1, tenant: p.tenant, firstAt: line.timestamp, lastAt: line.timestamp, classes: p.cls ? [p.cls] : [] });
      continue;
    }
    seen.count += 1;
    if (line.timestamp > seen.lastAt) seen.lastAt = line.timestamp;
    if (line.timestamp < seen.firstAt) seen.firstAt = line.timestamp;
    if (!seen.tenant) seen.tenant = p.tenant;
    if (p.cls && seen.classes.length < MAX_CLASSES && !seen.classes.includes(p.cls)) seen.classes.push(p.cls);
  }
  return [...byKey.values()].sort((a, b) => b.count - a.count || a.key.localeCompare(b.key));
}
