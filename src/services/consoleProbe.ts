import puppeteer from '@cloudflare/puppeteer';
import type { Env } from '../env';
import { consoleUri, httpAccessReader, readerConfigured, type AccessReader } from './accessPeople';
import { READOUT, type PageSeen } from './pageShot';

/**
 * Console checks for the acceptance assistant (RT-0297, for RT-0255; ADR 0050). Two read-only views of the platform
 * consoles behind Cloudflare Access, with no identity at all:
 * - a screenshot of a console host as a device that is not trusted sees it (fresh browser, no cookie, no session),
 *   with the chain of redirects it went through: shows whether the bare host is enough to reach single sign-on;
 * - a probe of a machine path (API, webhook, MCP) on a console host: GET or HEAD only, no key, no cookie, redirects not
 *   followed, only the status and a few headers come back, never the body.
 * Hosts are limited to the consoles the Access organisation lists, paths to an allow-list. Nothing is written anywhere.
 */

export interface ConsoleHost { name: string; host: string }

/** The console hosts the hub may look at: one per Access app, as handed out (host only). */
export async function consoleHosts(env: Env, reader: AccessReader = httpAccessReader): Promise<ConsoleHost[] | null> {
  if (!readerConfigured(env)) return null;
  const apps = await reader.apps(env);
  const seen = new Set<string>();
  const out: ConsoleHost[] = [];
  for (const app of apps) {
    const host = consoleUri(app, env.ACCESS_CONSOLE_DOMAIN);
    if (!host || host.includes('*') || seen.has(host)) continue;
    seen.add(host);
    out.push({ name: app.name, host });
  }
  return out.sort((a, b) => a.host.localeCompare(b.host));
}

const HOST_RE = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/;
export const isHostName = (value: string): boolean => value.length <= 253 && HOST_RE.test(value);

/** Exact paths and path prefixes a probe may call: entry pages, health, API, webhook and MCP endpoints. */
export const PROBE_EXACT = ['/', '/sso', '/login', '/health', '/healthz', '/mcp', '/robots.txt'] as const;
export const PROBE_PREFIXES = ['/api/', '/webhook/', '/webhooks/', '/mcp/', '/.well-known/', '/sso/'] as const;

/** A probe path: allow-listed, plain characters, no query, no dot segments. */
export function isProbePath(path: string): boolean {
  if (path.length > 200 || !/^\/[A-Za-z0-9._~/-]*$/.test(path)) return false;
  if (path.split('/').some((segment) => segment === '.' || segment === '..') || path.includes('//')) return false;
  return (PROBE_EXACT as readonly string[]).includes(path) || PROBE_PREFIXES.some((prefix) => path.startsWith(prefix));
}

export const PROBE_METHODS = ['GET', 'HEAD'] as const;
export type ProbeMethod = (typeof PROBE_METHODS)[number];

/** Response headers worth comparing; everything else (cookies included) is dropped. */
const KEPT_HEADERS = [
  'location', 'content-type', 'content-length', 'cache-control', 'www-authenticate', 'server', 'allow',
  'access-control-allow-origin', 'strict-transport-security', 'x-frame-options', 'content-security-policy',
] as const;

export interface ProbeResult { url: string; method: ProbeMethod; status: number; headers: Record<string, string>; elapsed_ms: number }

/** Strips the query of a URL that is shown back (Access and OIDC redirects carry state, nonce and codes there). */
export function withoutQuery(raw: string): string {
  try {
    const url = new URL(raw);
    return `${url.origin}${url.pathname}${url.search ? '?…' : ''}`;
  } catch {
    return '';
  }
}

export async function probe(host: string, path: string, method: ProbeMethod, fetcher: typeof fetch = fetch): Promise<ProbeResult> {
  const url = `https://${host}${path}`;
  const started = Date.now();
  const response = await fetcher(url, {
    method, redirect: 'manual', headers: { 'User-Agent': 'rt-hub-inspect/1 (read-only probe)', Accept: '*/*' },
    signal: AbortSignal.timeout(15_000),
  });
  // The body is never read back; cancel it so the connection is released.
  await response.body?.cancel();
  const headers: Record<string, string> = {};
  for (const name of KEPT_HEADERS) {
    const value = response.headers.get(name);
    if (value !== null) headers[name] = name === 'location' ? withoutQuery(new URL(value, url).toString()) : value.slice(0, 300);
  }
  return { url, method, status: response.status, headers, elapsed_ms: Date.now() - started };
}

export interface Hop { url: string; status: number }
export interface ConsoleCaptureResult { png: Uint8Array; seen: PageSeen; hops: Hop[]; final_url: string; blocked: string[] }
/** A port so the service is testable without a browser: opens `url` with no cookie and returns the shot. */
export type ConsoleCapture = (url: string, viewport: 'desktop' | 'mobile') => Promise<ConsoleCaptureResult>;

const VIEWPORTS = { desktop: { width: 1280, height: 900 }, mobile: { width: 390, height: 844, isMobile: true, deviceScaleFactor: 2 } } as const;
const SETTLE_MS = 20_000;
const HOPS_MAX = 20;

/**
 * Fresh headless browser, no cookie: what a device that is not trusted sees on `url`. Only GET and HEAD leave the page
 * (a form post is aborted, so nothing is ever submitted); main-frame responses are recorded as hops, queries stripped.
 */
export const browserConsoleCapture = (binding: Fetcher): ConsoleCapture => async (url, viewport) => {
  const browser = await puppeteer.launch(binding as unknown as Parameters<typeof puppeteer.launch>[0]);
  try {
    const page = await browser.newPage();
    await page.setViewport(VIEWPORTS[viewport]);
    const hops: Hop[] = [];
    const blocked: string[] = [];
    await page.setRequestInterception(true);
    page.on('request', (req) => {
      if (req.method() === 'GET' || req.method() === 'HEAD') { void req.continue(); return; }
      if (blocked.length < HOPS_MAX) blocked.push(`${req.method()} ${withoutQuery(req.url())}`);
      void req.abort();
    });
    page.on('response', (res) => {
      const req = res.request();
      if (req.isNavigationRequest() && req.frame() === page.mainFrame() && hops.length < HOPS_MAX) {
        hops.push({ url: withoutQuery(res.url()), status: res.status() });
      }
    });
    await page.goto(url, { waitUntil: 'networkidle0', timeout: SETTLE_MS });
    const seen = (await page.evaluate(READOUT)) as PageSeen;
    const shot = await page.screenshot({ type: 'png', fullPage: false });
    return { png: new Uint8Array(shot), seen: { ...seen, path: withoutQuery(page.url()) }, hops, final_url: withoutQuery(page.url()), blocked };
  } finally {
    await browser.close();
  }
};
