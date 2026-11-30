/**
 * Privacy scrubber for the error reports sent to Sentry (RT-0679, ADR 0105). Pure and platform-free.
 * The Worker (src/observability/scrub.ts) and the web app (web/src/observability/scrub.ts) carry byte-identical copies,
 * because web/ may reach src/ only through @shared; test/sentry.test.ts fails when the two drift.
 *
 * What a report keeps of the request: the method, the URL without query string, fragment or user info (token-looking
 * path segments redacted) and two headers (user-agent, content-type). Cookies, other headers, the query string, the
 * body and the user are dropped. E-mail addresses, phone-like numbers and bearer/token-looking strings are redacted from
 * the message, the exception values, the breadcrumbs and the transaction name.
 */

/** Request headers a report may carry; every other header (cookie, authorization, referer, ...) is dropped. */
export const KEPT_HEADERS: readonly string[] = ['user-agent', 'content-type'];

/** The parts of a Sentry event the scrubber reads or rewrites; any Sentry ErrorEvent fits. */
export interface ScrubbableEvent {
  message?: string;
  logentry?: { message?: string; params?: unknown[] };
  transaction?: string;
  exception?: { values?: Array<{ value?: string }> };
  breadcrumbs?: Array<{ message?: string; data?: { [key: string]: unknown } }>;
  request?: { url?: string; method?: string; headers?: { [key: string]: string } };
  user?: unknown;
}

const REDACTED = '[redacted]';
const URL_IN_TEXT = /\bhttps?:\/\/[^\s"'<>()]+/gi;
const AUTH_SCHEME = /\b(Bearer|Basic)\s+[\w.~+/=-]+/gi;
const SECRET_PAIR = /\b([\w-]*?(?:token|secret|password|passwd|api[_-]?key|authorization|cookie|signature|sig|dsn))("?\s*[:=]\s*"?)([^\s"',;&}]+)/gi;
const KNOWN_TOKEN = /\b(?:sk-ant-[\w-]{8,}|sk-[A-Za-z0-9]{20,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_\w{20,}|xox[abprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16})/g;
const JWT = /\beyJ[\w-]{5,}\.[\w-]{5,}\.[\w-]*/g;
const EMAIL = /[\w.%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g;
/** A long run of letters and digits mixed: an API key, a signature, a session or link token. */
const OPAQUE = /\b(?=[\w-]*\d)(?=[\w-]*[A-Za-z])[\w-]{24,}\b/g;
/** A path segment that looks like a capability (signed link, alert key, device code) rather than a route word. */
const PATH_SEGMENT = /\/([\w-]{16,})(?=[/?#\s"']|$)/g;
/** No lookbehind: older Safari cannot parse it, and the web copy of this file runs there. */
const PHONE = /(^|[^\w+])(\+?\d[\d\s().-]{7,18}\d)(?!\w)/g;
const SECRET_KEY = /token|secret|password|passwd|authorization|cookie|signature|api[_-]?key|dsn|session/i;
const URL_KEY = /^(url|from|to|href)$/i;
const MAX_DEPTH = 4;

const redactSegment = (match: string, segment: string): string => (/\d|[A-Z]/.test(segment) ? `/${REDACTED}` : match);

const redactPhone = (match: string, lead: string, number: string): string => {
  const digits = number.replace(/\D/g, '').length;
  const isDate = /^\d{4}-\d{2}-\d{2}/.test(number);
  return digits >= 9 && digits <= 15 && !isDate ? `${lead}[phone]` : match;
};

/** A URL without its query string, fragment and user info, with token-looking path segments redacted. */
export function scrubUrl(url: string): string {
  const cut = url.search(/[?#]/);
  const base = (cut === -1 ? url : url.slice(0, cut)).replace(/^([a-z][\w+.-]*:\/\/)[^/@\s]*@/i, '$1');
  return base.replace(PATH_SEGMENT, redactSegment);
}

/** Free text with URLs scrubbed and e-mails, phone-like numbers and token-looking strings redacted. */
export function redactText(text: string): string {
  return text
    .replace(URL_IN_TEXT, scrubUrl)
    .replace(AUTH_SCHEME, '$1 [token]')
    .replace(SECRET_PAIR, `$1$2${REDACTED}`)
    .replace(KNOWN_TOKEN, '[token]')
    .replace(JWT, '[token]')
    .replace(EMAIL, '[email]')
    .replace(OPAQUE, '[token]')
    .replace(PATH_SEGMENT, redactSegment)
    .replace(PHONE, redactPhone);
}

/** Breadcrumb data: strings redacted, secret-named keys blanked, nesting deeper than a few levels dropped. */
function redactValue(value: unknown, depth: number): unknown {
  if (typeof value === 'string') return redactText(value);
  if (value === null || typeof value !== 'object') return value;
  if (depth >= MAX_DEPTH) return REDACTED;
  if (Array.isArray(value)) return value.map((item) => redactValue(item, depth + 1));
  return Object.fromEntries(Object.entries(value).map(([key, item]) => {
    if (SECRET_KEY.test(key)) return [key, REDACTED];
    if (typeof item === 'string' && URL_KEY.test(key)) return [key, redactText(scrubUrl(item))];
    return [key, redactValue(item, depth + 1)];
  }));
}

function keptHeaders(headers: { [key: string]: string }): { [key: string]: string } {
  return Object.fromEntries(Object.entries(headers).filter(([name]) => KEPT_HEADERS.includes(name.toLowerCase())));
}

/**
 * Sentry `beforeSend`: rewrites the event in place and returns it. Never throws on a missing part, so a report is
 * never lost to the scrubber itself.
 */
export function scrubEvent<T extends ScrubbableEvent>(event: T): T {
  const target: ScrubbableEvent = event;
  delete target.user;
  if (target.request) {
    const { url, method, headers } = target.request;
    target.request = {
      ...(url ? { url: redactText(scrubUrl(url)) } : {}),
      ...(method ? { method } : {}),
      ...(headers ? { headers: keptHeaders(headers) } : {}),
    };
  }
  if (target.message) target.message = redactText(target.message);
  if (target.logentry) {
    target.logentry = {
      ...(target.logentry.message ? { message: redactText(target.logentry.message) } : {}),
      ...(target.logentry.params ? { params: target.logentry.params.map((param) => redactValue(param, 1)) } : {}),
    };
  }
  if (target.transaction) target.transaction = redactText(target.transaction);
  for (const exception of target.exception?.values ?? []) {
    if (exception.value) exception.value = redactText(exception.value);
  }
  if (target.breadcrumbs) {
    target.breadcrumbs = target.breadcrumbs.map((crumb) => ({
      ...crumb,
      ...(crumb.message ? { message: redactText(crumb.message) } : {}),
      ...(crumb.data ? { data: redactValue(crumb.data, 0) as { [key: string]: unknown } } : {}),
    }));
  }
  return event;
}
