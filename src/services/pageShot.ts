import puppeteer from '@cloudflare/puppeteer';
import { testEmailDomain } from '../deployment';
import type { Env } from '../env';
import { createCaptureSession, revokeSession } from '../sessions';
import { readQuality, type PageQuality } from './pageQuality';
import { testAccount, type ShotRole, type ShotViewport } from './roleShot';

/**
 * Page screenshots of the running hub for the acceptance check (RT-0284, for RT-0272): the edit form of a request
 * (new requests go through the chat since RT-1690; chat_screenshot shows that page), the request list filtered by project and customer, or one request's page. Same test
 * accounts and capture sessions as the role shots (ADR 0037), read only and revoked right after; a page-shot session may
 * also read the request list and the chosen project's customers. The model reading the result may not see the picture
 * (an MCP tool result reaches it as text only), so each shot also returns what the page shows, read from the DOM:
 * headings, choices with their options, buttons and the visible text.
 */

export const SHOT_PAGES = ['form', 'list', 'request', 'library', 'customers', 'app', 'costs', 'evidence'] as const;
/** Tabs of a project in the library (web/src/pages/Library.tsx). */
export const LIBRARY_TABS = ['overview', 'platform', 'tenants'] as const;
/** The partner view of the library is an organisation admin's (RT-0228): a dedicated test account with org_admin. */
export const libraryAdminAccount = (env: Env): string => `ai-shot-orgadmin@${testEmailDomain(env)}`;
export type ShotPage = (typeof SHOT_PAGES)[number];
export const isShotPage = (value: unknown): value is ShotPage => SHOT_PAGES.includes(value as ShotPage);

export interface PageSeen {
  path: string;
  headings: string[];
  choices: Array<{ label: string; selected: string; disabled: boolean; options: string[] }>;
  buttons: Array<{ text: string; on: boolean }>;
  rows: string[];
  notes: string[];
  text: string;
}

/** quality: axe findings and loading figures (RT-0318); absent when the capture port does not measure. */
export interface PageCaptureResult { png: Uint8Array; seen: PageSeen; quality?: PageQuality }
/** A port so the service is testable without a browser: opens `url` with the cookie set, returns PNG bytes and the readout. */
export type PageCapture = (url: string, cookie: { name: string; value: string; domain: string }, viewport: ShotViewport) => Promise<PageCaptureResult>;

const VIEWPORTS = { desktop: { width: 1280, height: 900 }, mobile: { width: 390, height: 844, isMobile: true, deviceScaleFactor: 2 } } as const;
const SETTLE_MS = 20_000;

/** Runs in the page: what a person sees, as text. Hidden elements are skipped. */
export const READOUT = `(() => {
  const clean = (t) => String(t || '').replace(/\\s+/g, ' ').trim();
  const shown = (el) => !!(el.offsetWidth || el.offsetHeight || el.getClientRects().length);
  const root = document.querySelector('main') || document.body;
  const all = (sel) => Array.from(root.querySelectorAll(sel)).filter(shown);
  const labelOf = (el) => clean(el.getAttribute('aria-label') || (el.id && (document.querySelector('label[for="' + el.id + '"]') || {}).textContent) || el.name || el.id);
  return {
    path: location.pathname + location.search,
    headings: all('h1, h2, h3, .wiz-label, legend').map((e) => clean(e.textContent)).filter(Boolean).slice(0, 40),
    choices: all('select').map((s) => ({
      label: labelOf(s), selected: clean(s.selectedOptions[0] ? s.selectedOptions[0].textContent : ''), disabled: s.disabled,
      options: Array.from(s.options).map((o) => clean(o.textContent)).slice(0, 80),
    })),
    buttons: all('button, [role="tab"]').map((b) => ({
      text: clean(b.textContent).slice(0, 80),
      on: b.getAttribute('aria-pressed') === 'true' || b.getAttribute('aria-selected') === 'true' || b.getAttribute('aria-checked') === 'true',
    })).filter((b) => b.text).slice(0, 80),
    rows: all('a[href^="/r/"]').map((a) => clean(a.textContent).slice(0, 200)).slice(0, 100),
    notes: all('.hint, .err, [role="alert"], [role="status"]').map((e) => clean(e.textContent)).filter(Boolean).slice(0, 30),
    text: clean(root.innerText).slice(0, 6000),
  };
})()`;

export const browserPageCapture = (binding: Fetcher): PageCapture => async (url, cookie, viewport) => {
  const browser = await puppeteer.launch(binding as unknown as Parameters<typeof puppeteer.launch>[0]);
  try {
    const page = await browser.newPage();
    await page.setViewport(VIEWPORTS[viewport]);
    await page.setCookie({ ...cookie, path: '/', httpOnly: true, secure: true, sameSite: 'Lax' });
    await page.goto(url, { waitUntil: 'networkidle0', timeout: SETTLE_MS });
    const seen = (await page.evaluate(READOUT)) as PageSeen;
    const quality = await readQuality(page as unknown as Parameters<typeof readQuality>[0], new URL(url).origin);
    const shot = await page.screenshot({ type: 'png', fullPage: true });
    return { png: new Uint8Array(shot), seen, quality };
  } finally {
    await browser.close();
  }
};

export interface PageShotOptions { project?: string; tenant?: string; kpi?: string; tab?: string; org?: string; customer?: string; bundle?: string }
export interface PageShotResult extends PageCaptureResult { role: ShotRole; account: string; url: string; viewport: ShotViewport; page: ShotPage }

/** The path of the asked page; the list carries its presets in the query string (see RequestList). */
export function pagePath(page: ShotPage, requestId: number, options: PageShotOptions): string {
  if (page === 'request') return `/r/${requestId}`;
  // The form only edits an existing request (RT-1690).
  if (page === 'form') return `/r/${requestId}/edit`;
  // "Ứng dụng & thông báo" (RT-0366 L4, RT-0389): install card and device notifications.
  if (page === 'app') return '/app';
  // Cost page (RT-0425): `org` narrows it to one organisation as the owner's filter does.
  if (page === 'costs') return options.org ? `/costs?org=${encodeURIComponent(options.org)}` : '/costs';
  // Signed evidence bundle check page (RT-0517); the capture session may read only bundles linked to its request.
  if (page === 'evidence') return `/evidence/${encodeURIComponent(options.bundle ?? '')}`;
  if (page === 'customers') return options.customer ? `/customers/${encodeURIComponent(options.customer)}` : '/customers';
  if (page === 'library') {
    if (!options.project) return '/library';
    const tab = options.tab && options.tab !== 'overview' ? `?tab=${encodeURIComponent(options.tab)}` : '';
    return `/library/${encodeURIComponent(options.project)}${tab}`;
  }
  const query = new URLSearchParams();
  if (options.project) query.set('project', options.project);
  if (options.tenant) query.set('tenant', options.tenant);
  query.set('kpi', options.kpi || 'all');
  return `/?${query.toString()}`;
}

export type PageShotOutcome = PageShotResult | { missing: 'request' | 'project' | 'org' };

/**
 * Takes the shot. The capture session is scoped to the request asked for and to the organisation of the chosen project
 * (or of that request when no project is chosen), so a partner shot shows what that organisation's people see. It is
 * revoked whatever happens.
 */
export async function pageShot(
  env: Env, capture: PageCapture, requestId: number, role: ShotRole, viewport: ShotViewport, page: ShotPage, options: PageShotOptions = {},
): Promise<PageShotOutcome> {
  const request = await env.DB.prepare('SELECT r.id, p.org FROM requests r JOIN projects p ON p.id = r.project_id WHERE r.id = ?')
    .bind(requestId).first<{ id: number; org: string }>();
  if (!request) return { missing: 'request' };
  let org = request.org;
  if (options.project) {
    const project = await env.DB.prepare('SELECT org FROM projects WHERE id = ?').bind(options.project).first<{ org: string }>();
    if (!project) return { missing: 'project' };
    org = project.org;
  } else if (options.org) {
    const known = await env.DB.prepare('SELECT id FROM orgs WHERE id = ?').bind(options.org).first<{ id: string }>();
    if (!known) return { missing: 'org' };
    org = known.id;
  }
  const library = page === 'library';
  const account = library && role === 'partner' ? libraryAdminAccount(env) : testAccount(env, role);
  const scope = library ? 'library' : page !== 'request';
  const session = await createCaptureSession(env, account, requestId, org, `Ảnh trang ${page} (AI) yêu cầu #${requestId}`, scope);
  const url = `${env.PUBLIC_URL}${pagePath(page, requestId, options)}`;
  try {
    const shot = await capture(url, { name: 'rt_session', value: session.token, domain: new URL(env.PUBLIC_URL).hostname }, viewport);
    return { role, account, url, viewport, page, ...shot };
  } finally {
    await revokeSession(env, session.id);
  }
}
