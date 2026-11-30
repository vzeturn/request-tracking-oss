import puppeteer from '@cloudflare/puppeteer';
import type { Env } from '../env';
import { createCaptureSession, revokeSession } from '../sessions';
import { testAccount, type ShotRole, type ShotViewport } from './roleShot';

/**
 * Saved-view check of the request list for the acceptance check (RT-0399, for RT-0366): in a headless browser signed in
 * as the role's test account, type a fixed search into "Tìm yêu cầu", turn the status grouping off, save the filters as
 * a view, reload, pick the view again and read back what the list restored. The view is the test account's own and is
 * always deleted afterwards (in the page, then by the server as a safety net), so none is left behind. The capture
 * session is the "views" scope (it may save and delete saved views, nothing else) and is revoked whatever happens.
 */

export const VIEW_SEARCH_TERM = 'RT-0';
export const VIEW_NAME_PREFIX = 'AI kiểm tra ';

export interface ViewSeen {
  /** What the list restored after reload + choosing the view. */
  search_value: string;
  /** null when the page has no grouping toggle. */
  group_checked: boolean | null;
  row_count: number;
  url: string;
  /** The view was offered in the picker after saving, and chosen again after the reload. */
  saved_listed: boolean;
  restored: boolean;
  /** Result of deleting the view from inside the page: deleted, none (nothing to delete) or failed. */
  cleanup: 'deleted' | 'none' | 'failed';
}
export interface ViewCheckResult { role: ShotRole; account: string; url: string; viewport: ShotViewport; view_name: string; png: Uint8Array; seen: ViewSeen; cleanup: 'deleted' | 'deleted_by_server' | 'none' | 'failed' }

/** A port so the service is testable without a browser. */
export type ViewCapture = (url: string, cookie: { name: string; value: string; domain: string }, viewport: ShotViewport, viewName: string, term: string)
  => Promise<{ png: Uint8Array; seen: ViewSeen }>;

const VIEWPORTS = { desktop: { width: 1280, height: 900 }, mobile: { width: 390, height: 844, isMobile: true, deviceScaleFactor: 2 } } as const;
const LOAD_MS = 20_000;
const SEARCH = 'input[aria-label="Tìm yêu cầu"]';
const PICKER = 'select[aria-label="Chế độ xem đã lưu"]';
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Clicks the first visible button whose text is exactly `text`; false when there is none. */
const clickButton = (text: string) => `(() => {
  const b = [...document.querySelectorAll('button')].find((e) => e.textContent.trim() === ${JSON.stringify(text)} && !e.disabled);
  if (!b) return false; b.click(); return true;
})()`;

const READ_BACK = `(() => ({
  search_value: document.querySelector(${JSON.stringify(SEARCH)})?.value ?? '',
  group_checked: document.querySelector('.group-toggle input') ? document.querySelector('.group-toggle input').checked : null,
  row_count: document.querySelectorAll('a.rq').length,
  url: location.pathname + location.search,
}))()`;

/** Runs in the page: deletes the views of that name through the real API; the session cookie is the test account's. */
const cleanupScript = (name: string) => `(async () => {
  const r = await fetch('/api/me/views', { credentials: 'same-origin' });
  if (!r.ok) return 'failed';
  const mine = (await r.json()).filter((v) => v.name === ${JSON.stringify(name)});
  for (const v of mine) {
    const d = await fetch('/api/me/views/' + v.id, { method: 'DELETE', credentials: 'same-origin' });
    if (!d.ok && d.status !== 404) return 'failed';
  }
  return mine.length ? 'deleted' : 'none';
})()`;

export const browserViewCapture = (binding: Fetcher): ViewCapture => async (url, cookie, viewport, viewName, term) => {
  const browser = await puppeteer.launch(binding as unknown as Parameters<typeof puppeteer.launch>[0]);
  try {
    const page = await browser.newPage();
    await page.setViewport(VIEWPORTS[viewport]);
    await page.setCookie({ ...cookie, path: '/', httpOnly: true, secure: true, sameSite: 'Lax' });
    let cleanup: ViewSeen['cleanup'] = 'none';
    let outcome: { png: Uint8Array; seen: Omit<ViewSeen, 'cleanup'> } | undefined;
    try {
      await page.goto(url, { waitUntil: 'networkidle0', timeout: LOAD_MS });
      await page.waitForSelector(SEARCH, { timeout: LOAD_MS });
      await page.type(SEARCH, term);
      await page.evaluate(`(() => { const c = document.querySelector('.group-toggle input'); if (c && c.checked) c.click(); })()`);
      await pause(1200);
      if (!(await page.evaluate(clickButton('Lưu chế độ xem')))) throw new Error('the "Lưu chế độ xem" button was not found');
      await page.waitForSelector('input[aria-label="Tên chế độ xem"]', { timeout: 10_000 });
      await page.type('input[aria-label="Tên chế độ xem"]', viewName);
      if (!(await page.evaluate(clickButton('Lưu')))) throw new Error('the "Lưu" button was not found');
      const listed = `[...document.querySelectorAll(${JSON.stringify(`${PICKER} option`)})].some((o) => o.textContent.trim() === ${JSON.stringify(viewName)})`;
      await page.waitForFunction(listed, { timeout: 10_000 });
      await page.reload({ waitUntil: 'networkidle0', timeout: LOAD_MS });
      await page.waitForSelector(PICKER, { timeout: LOAD_MS });
      const value = (await page.evaluate(`([...document.querySelectorAll(${JSON.stringify(`${PICKER} option`)})].find((o) => o.textContent.trim() === ${JSON.stringify(viewName)}) || {}).value || ''`)) as string;
      if (value) await page.select(PICKER, value);
      await pause(1500);
      const seen = (await page.evaluate(READ_BACK)) as Omit<ViewSeen, 'cleanup' | 'saved_listed' | 'restored'>;
      const png = new Uint8Array(await page.screenshot({ type: 'png', fullPage: true }));
      outcome = { png, seen: { ...seen, saved_listed: value !== '', restored: value !== '' && seen.search_value === term } };
    } finally {
      try {
        cleanup = (await page.evaluate(cleanupScript(viewName))) as ViewSeen['cleanup'];
      } catch (error) {
        cleanup = 'failed';
        console.error(JSON.stringify({ event: 'view_check_cleanup_failed', view: viewName, error: error instanceof Error ? error.message : String(error) }));
      }
    }
    if (!outcome) throw new Error('the saved-view check did not finish');
    return { png: outcome.png, seen: { ...outcome.seen, cleanup } };
  } finally {
    await browser.close();
  }
};

/** Takes the check; null when the request does not exist. Session revoked and the view deleted whatever happens. */
export async function viewCheck(env: Env, capture: ViewCapture, requestId: number, role: ShotRole, viewport: ShotViewport): Promise<ViewCheckResult | null> {
  const request = await env.DB.prepare('SELECT r.id, p.org FROM requests r JOIN projects p ON p.id = r.project_id WHERE r.id = ?')
    .bind(requestId).first<{ id: number; org: string }>();
  if (!request) return null;
  const account = testAccount(env, role);
  const viewName = `${VIEW_NAME_PREFIX}${new Date().toISOString()}`;
  const session = await createCaptureSession(env, account, requestId, request.org, `Kiểm tra chế độ xem (AI) yêu cầu #${requestId}`, 'views');
  const url = `${env.PUBLIC_URL}/`;
  let browserCleanup: ViewSeen['cleanup'] | 'unknown' = 'unknown';
  try {
    const { png, seen } = await capture(url, { name: 'rt_session', value: session.token, domain: new URL(env.PUBLIC_URL).hostname }, viewport, viewName, VIEW_SEARCH_TERM);
    browserCleanup = seen.cleanup;
    const cleanup = await finishCleanup(env, account, viewName, browserCleanup);
    return { role, account, url, viewport, view_name: viewName, png, seen, cleanup };
  } finally {
    // A throwing capture still must not leave the view: delete by exact name, then revoke.
    if (browserCleanup === 'unknown') await finishCleanup(env, account, viewName, 'unknown');
    await revokeSession(env, session.id);
  }
}

/** The server-side safety net: whatever the page says, no view of that name may remain for the test account. */
async function finishCleanup(env: Env, account: string, viewName: string, fromPage: ViewSeen['cleanup'] | 'unknown'): Promise<ViewCheckResult['cleanup']> {
  try {
    const left = await env.DB.prepare('SELECT COUNT(*) AS n FROM saved_views WHERE user_email = ? AND name = ?').bind(account, viewName).first<{ n: number }>();
    if (!left?.n) return fromPage === 'unknown' ? 'none' : fromPage === 'failed' ? 'none' : fromPage;
    await env.DB.prepare('DELETE FROM saved_views WHERE user_email = ? AND name = ?').bind(account, viewName).run();
    console.error(JSON.stringify({ event: 'view_check_cleanup_by_server', view: viewName, page_said: fromPage }));
    return 'deleted_by_server';
  } catch (error) {
    console.error(JSON.stringify({ event: 'view_check_cleanup_failed', view: viewName, error: error instanceof Error ? error.message : String(error) }));
    return 'failed';
  }
}
