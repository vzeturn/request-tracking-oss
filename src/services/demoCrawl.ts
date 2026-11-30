/**
 * Demo crawl rules (RT-1407 slice 1, ADR 0152): pure checks shared by the hub (demoRegistry, demoCrawlStore) and the
 * runner (scripts/demo-crawl/run.mjs). A demo entry says WHERE to look (base URL, routes) and HOW to sign in: steps that
 * name kit keys, never their values. A crawl reports measurements and UI labels only, never page text or data.
 *
 * Errors are thrown as DemoSpecError; the hub turns them into a 400 answer, the runner stops the project.
 */

export class DemoSpecError extends Error {}

export const DEMO_VIEWPORTS = { desktop: { width: 1440, height: 900 }, mobile: { width: 390, height: 844 } } as const;
export type DemoViewport = keyof typeof DEMO_VIEWPORTS;
export const isDemoViewport = (value: unknown): value is DemoViewport => value === 'desktop' || value === 'mobile';

/** mask_data: tables, grids, inputs and contact links are covered in the picture. redact_text: also every text outside the UI chrome. */
export const PRIVACY_MODES = ['mask_data', 'redact_text'] as const;
export type PrivacyMode = (typeof PRIVACY_MODES)[number];
/** Industry of the demo, the key of the industry checklist and leaders (designKnowledge area 'industry'). */
export const DOMAINS = ['hotel_pms', 'fnb_spa_pos', 'online_checkin', 'other'] as const;
export type Domain = (typeof DOMAINS)[number];

export const KEY_RE = /^[A-Z][A-Z0-9_]{2,63}$/;
export const ROUTE_NAME_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;
/** Route name of the row a runner records when the sign-in itself failed. */
export const LOGIN_ROUTE = 'login';
export const MAX_ROUTES = 16;
export const MAX_STEPS = 12;
export const MAX_LABELS = 80;
export const MAX_SIGNATURES = 5;
/** Covered in every picture: data cells, form values and contact links. A demo adds its own with `mask`. */
export const DEFAULT_MASK = ['table tbody', '[role=grid] [role=row]', 'input', 'textarea', 'select', '[data-pii]', 'a[href^="tel:"]', 'a[href^="mailto:"]'];

export type LoginStep =
  | { goto: string }
  | { fill: string; key: string }
  | { totp: string; key: string }
  | { keypad: string }
  | { click: string; optional?: boolean }
  | { wait_away: string }
  | { wait_for: string };

export interface DemoRoute { name: string; path: string }
export interface DemoSpec {
  base_url: string;
  domain: Domain;
  privacy: PrivacyMode;
  login: LoginStep[];
  /** Same-origin path prefixes a non-GET request may go to (the sign-in endpoints); every other write is aborted. */
  post_allow: string[];
  routes: DemoRoute[];
  mask: string[];
  note: string;
  /**
   * false when the routes reach only entry pages (the flows sit behind a sign-in or a booking lookup the crawl does not do):
   * a feature absent from those pages is no evidence it is absent from the product, so the function dimension is not scored.
   */
  reaches_flows: boolean;
}

const record = (value: unknown): Record<string, unknown> => (value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {});
const fail = (message: string): never => { throw new DemoSpecError(message); };

function pathOf(value: unknown, label: string): string {
  const path = typeof value === 'string' ? value.trim() : '';
  if (!/^\/[A-Za-z0-9._~!$&'()*+,;=:@%/-]{0,199}$/.test(path) || path.includes('//')) fail(`${label} must be a path that starts with "/" (no host, query or fragment).`);
  return path;
}

function selectorOf(value: unknown, label: string): string {
  const selector = typeof value === 'string' ? value.trim() : '';
  if (selector === '' || selector.length > 200 || /[\n\r]/.test(selector)) fail(`${label} must be a selector of 1-200 characters.`);
  return selector;
}

function keyOf(value: unknown, label: string): string {
  if (typeof value !== 'string' || !KEY_RE.test(value)) fail(`${label} must be a kit key NAME (A-Z, 0-9, _), never a value.`);
  return value as string;
}

function stepOf(raw: unknown, index: number): LoginStep {
  const step = record(raw);
  const at = `login[${index}]`;
  const kinds = ['goto', 'fill', 'totp', 'keypad', 'click', 'wait_away', 'wait_for'].filter((k) => k in step);
  if (kinds.length !== 1) fail(`${at} must have exactly one of goto, fill, totp, keypad, click, wait_away, wait_for.`);
  const allowed = new Set([kinds[0], 'key', 'optional']);
  for (const k of Object.keys(step)) if (!allowed.has(k)) fail(`${at} has an unknown field: ${k}.`);
  switch (kinds[0]) {
    case 'goto': return { goto: pathOf(step.goto, `${at}.goto`) };
    case 'fill': return { fill: selectorOf(step.fill, `${at}.fill`), key: keyOf(step.key, `${at}.key`) };
    case 'totp': return { totp: selectorOf(step.totp, `${at}.totp`), key: keyOf(step.key, `${at}.key`) };
    case 'keypad': return { keypad: keyOf(step.keypad, `${at}.keypad`) };
    case 'click': return step.optional === true ? { click: selectorOf(step.click, `${at}.click`), optional: true } : { click: selectorOf(step.click, `${at}.click`) };
    case 'wait_away': return { wait_away: pathOf(step.wait_away, `${at}.wait_away`) };
    default: return { wait_for: selectorOf(step.wait_for, `${at}.wait_for`) };
  }
}

/** Validates a demo entry. Only https, a bounded route list with unique names, and sign-in steps that name kit keys. */
export function parseDemoSpec(raw: unknown): DemoSpec {
  const input = record(raw);
  let base: URL;
  try {
    base = new URL(typeof input.base_url === 'string' ? input.base_url.trim() : '');
  } catch {
    return fail('base_url must be an absolute https URL.');
  }
  if (base.protocol !== 'https:' || base.username || base.password || base.search || base.hash || base.pathname !== '/') fail('base_url must be an https origin such as https://demo.example.com (no path, query or credentials).');
  const domain = DOMAINS.includes(input.domain as Domain) ? (input.domain as Domain) : fail(`domain must be one of ${DOMAINS.join(', ')}.`);
  const privacy = input.privacy === undefined ? 'mask_data' : PRIVACY_MODES.includes(input.privacy as PrivacyMode) ? (input.privacy as PrivacyMode) : fail(`privacy must be one of ${PRIVACY_MODES.join(', ')}.`);
  const rawSteps = input.login ?? [];
  if (!Array.isArray(rawSteps) || rawSteps.length > MAX_STEPS) fail(`login must be an array of at most ${MAX_STEPS} steps.`);
  const login = (rawSteps as unknown[]).map(stepOf);
  const rawAllow = input.post_allow ?? [];
  if (!Array.isArray(rawAllow) || rawAllow.length > 8) fail('post_allow must be an array of at most 8 paths.');
  const post_allow = (rawAllow as unknown[]).map((p, i) => pathOf(p, `post_allow[${i}]`));
  if (login.length === 0 && post_allow.length > 0) fail('post_allow is only for sign-in endpoints: a demo without login steps allows no write.');
  const rawRoutes = input.routes;
  if (!Array.isArray(rawRoutes) || rawRoutes.length === 0 || rawRoutes.length > MAX_ROUTES) fail(`routes must list 1-${MAX_ROUTES} pages.`);
  const names = new Set<string>();
  const routes = (rawRoutes as unknown[]).map((r, i) => {
    const route = record(r);
    const name = typeof route.name === 'string' ? route.name : '';
    if (!ROUTE_NAME_RE.test(name) || name === LOGIN_ROUTE) fail(`routes[${i}].name must be lower-case letters, digits, hyphen (not "${LOGIN_ROUTE}").`);
    if (names.has(name)) fail(`routes[${i}].name repeats "${name}".`);
    names.add(name);
    return { name, path: pathOf(route.path, `routes[${i}].path`) };
  });
  const rawMask = input.mask ?? [];
  if (!Array.isArray(rawMask) || rawMask.length > 16) fail('mask must be an array of at most 16 selectors.');
  const mask = (rawMask as unknown[]).map((s, i) => selectorOf(s, `mask[${i}]`));
  const note = typeof input.note === 'string' ? input.note.trim().slice(0, 500) : '';
  const reaches_flows = input.reaches_flows === undefined ? true : typeof input.reaches_flows === 'boolean' ? input.reaches_flows : fail('reaches_flows must be true or false.');
  return { base_url: base.origin, domain, privacy, login, post_allow, routes, mask, note, reaches_flows };
}

/** Kit key names the sign-in needs, in order, without repeats. */
export function loginKeys(steps: LoginStep[]): string[] {
  const keys: string[] = [];
  for (const step of steps) {
    const key = 'key' in step ? step.key : 'keypad' in step ? step.keypad : null;
    if (key && !keys.includes(key)) keys.push(key);
  }
  return keys;
}

/** Read-only browsing: GET/HEAD/OPTIONS anywhere; any other method only to a same-origin sign-in path of post_allow. */
export function isRequestAllowed(spec: Pick<DemoSpec, 'base_url' | 'post_allow'>, method: string, url: string): boolean {
  const verb = method.toUpperCase();
  if (verb === 'GET' || verb === 'HEAD' || verb === 'OPTIONS') return true;
  let target: URL;
  try {
    target = new URL(url);
  } catch {
    return false;
  }
  if (target.origin !== new URL(spec.base_url).origin) return false;
  return spec.post_allow.some((p) => target.pathname === p || target.pathname.startsWith(p.endsWith('/') ? p : `${p}/`));
}

/** UI labels only: 2-40 characters, no digits or @ (ids, phone numbers, e-mails, amounts), deduplicated, capped. */
export function cleanLabels(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const label = item.replace(/\s+/g, ' ').trim();
    if (label.length < 2 || label.length > 40 || /[0-9@]/.test(label) || out.includes(label)) continue;
    out.push(label);
    if (out.length >= MAX_LABELS) break;
  }
  return out;
}

/** A console error as a signature: URLs cut to origin + path with ids blanked, quoted text, e-mails and numbers removed. */
export function redactSignature(text: string): string {
  return text
    .replace(/https?:\/\/[^\s'"()<>]+/g, (u) => {
      try {
        const url = new URL(u);
        return `${url.origin}${url.pathname.replace(/[0-9a-f]{8,}(-[0-9a-f]{4,})*/gi, '#').replace(/\d+/g, '#')}`;
      } catch {
        return '<url>';
      }
    })
    .replace(/[\w.+-]+@[\w-]+\.[\w.-]+/g, '<email>')
    .replace(/(["'`])[^"'`]*\1/g, '$1…$1')
    .replace(/\d+/g, '#')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 160);
}

export interface PageMetrics {
  lcp_ms: number | null; cls: number | null; inp_ms: number | null;
  axe: { critical: number; serious: number; moderate: number; minor: number; rules: string[] } | null;
  console_errors: number; console_signatures: string[]; blocked_writes: number;
  tokens: {
    css_vars: number; font_families: number; font_sizes: number; text_colors: number; bg_colors: number; radii: number;
    spacing_values: number; off_grid_ratio: number; dark_mode: boolean;
  } | null;
  ux: { small_targets: number; tiny_text: number; overflow_x: boolean; h1: number; has_main: boolean; has_nav: boolean; interactive: number } | null;
  labels: string[];
}

const count = (value: unknown, max = 100_000): number => (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.min(Math.round(value), max) : 0);
const measure = (value: unknown, max: number): number | null => (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.min(value, max) : null);

/** What the hub keeps of a runner's page report: bounded numbers, cleaned labels and signatures, nothing else. */
export function sanitizeMetrics(raw: unknown): PageMetrics {
  const input = record(raw);
  const axeIn = input.axe === null || input.axe === undefined ? null : record(input.axe);
  const tokensIn = input.tokens === null || input.tokens === undefined ? null : record(input.tokens);
  const uxIn = input.ux === null || input.ux === undefined ? null : record(input.ux);
  const signatures = Array.isArray(input.console_signatures) ? input.console_signatures : [];
  return {
    lcp_ms: measure(input.lcp_ms, 120_000),
    cls: measure(input.cls, 10) === null ? null : Math.round((measure(input.cls, 10) as number) * 1000) / 1000,
    inp_ms: measure(input.inp_ms, 60_000),
    axe: axeIn && {
      critical: count(axeIn.critical, 1000), serious: count(axeIn.serious, 1000), moderate: count(axeIn.moderate, 1000), minor: count(axeIn.minor, 1000),
      rules: (Array.isArray(axeIn.rules) ? axeIn.rules : []).filter((r): r is string => typeof r === 'string' && /^[a-z0-9-]{2,60}$/.test(r)).slice(0, 40),
    },
    console_errors: count(input.console_errors, 10_000),
    console_signatures: [...new Set(signatures.filter((s): s is string => typeof s === 'string').map(redactSignature).filter(Boolean))].slice(0, MAX_SIGNATURES),
    blocked_writes: count(input.blocked_writes, 10_000),
    tokens: tokensIn && {
      css_vars: count(tokensIn.css_vars), font_families: count(tokensIn.font_families), font_sizes: count(tokensIn.font_sizes),
      text_colors: count(tokensIn.text_colors), bg_colors: count(tokensIn.bg_colors), radii: count(tokensIn.radii),
      spacing_values: count(tokensIn.spacing_values),
      off_grid_ratio: Math.round(Math.min(Math.max(Number(tokensIn.off_grid_ratio) || 0, 0), 1) * 1000) / 1000,
      dark_mode: tokensIn.dark_mode === true,
    },
    ux: uxIn && {
      small_targets: count(uxIn.small_targets), tiny_text: count(uxIn.tiny_text), overflow_x: uxIn.overflow_x === true,
      h1: count(uxIn.h1, 100), has_main: uxIn.has_main === true, has_nav: uxIn.has_nav === true, interactive: count(uxIn.interactive),
    },
    labels: cleanLabels(input.labels),
  };
}
