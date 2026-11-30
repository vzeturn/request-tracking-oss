import puppeteer from '@cloudflare/puppeteer';
import type { Env } from '../env';
import { createCaptureSession, revokeSession } from '../sessions';
import { availableActions } from '../shared';
import { formGrowScenario, undoApprovePatch, undoApproveScenario } from './faultFlows';
import { testAccount, type ShotRole, type ShotViewport } from './roleShot';

/**
 * Fault screenshots for the acceptance check (RT-0399, for RT-0366): how the pages behave when the server misbehaves.
 * The fault is simulated ONLY inside the tool's own headless browser, by request interception: the page is told the
 * project's machine is asleep or that a write failed, while nothing reaches or changes the real server or any project
 * machine. The capture session stays read only (a write that slipped past the interception would be refused 403) and is
 * revoked whatever happens.
 *
 * Scenarios: asleep_retry (the new-request form of a SaaS project, customer list answered "unreachable" twice, then let
 * through: the retry hint shows and the customers load after) and server_error_rollback (a request page whose priority
 * change and comment get a 500: error toast, UI rolled back).
 */

export const FAULT_SCENARIOS = ['asleep_retry', 'server_error_rollback', 'undo_approve', 'form_grow'] as const;
export type FaultScenario = (typeof FAULT_SCENARIOS)[number];
export const isFaultScenario = (value: unknown): value is FaultScenario => FAULT_SCENARIOS.includes(value as FaultScenario);

export interface FaultCall { method: string; path: string; /** Status the page was given. */ status: number; /** "simulated" answered by the browser, "real" let through. */ served: 'simulated' | 'real' }
export interface FaultObservation {
  texts: string[];
  facts: Record<string, string | number | boolean | string[]>;
  calls: FaultCall[];
  /** server_error_rollback: every change the page showed was put back; asleep_retry: false. */
  rolled_back: boolean;
}
export interface FaultShotResult { role: ShotRole; account: string; url: string; viewport: ShotViewport; scenario: FaultScenario; project: string | null; png: Uint8Array; seen: FaultObservation }

/** A port so the service is testable without a browser. */
export type FaultCapture = (url: string, cookie: { name: string; value: string; domain: string }, viewport: ShotViewport, scenario: FaultScenario, projectId: string | null,
  extra?: FaultExtra) => Promise<{ png: Uint8Array; seen: FaultObservation }>;
/** undo_approve: the request and the actions the page shows before and after the (simulated) approval. */
export interface FaultExtra { requestId: number; submittedActions: string[]; approvedActions: string[] }

const VIEWPORTS = { desktop: { width: 1280, height: 900 }, mobile: { width: 390, height: 844, isMobile: true, deviceScaleFactor: 2 } } as const;
const LOAD_MS = 20_000;
const RETRY_HINT = 'Máy dự án đang ngủ, đang thử lại';
const CUSTOMERS_LOADED = 'Bỏ trống nếu yêu cầu áp dụng cho cả platform.';
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Polls the intercepted calls until one matches `path` or the time runs out; true when it came. */
export async function waitForCall(calls: readonly FaultCall[], path: RegExp, timeoutMs: number, stepMs = 250): Promise<boolean> {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    if (calls.some((call) => path.test(call.path))) return true;
    await pause(stepMs);
  }
  return calls.some((call) => path.test(call.path));
}
const SLEEPING_TENANTS = /\/api\/projects\/[a-z0-9][a-z0-9_-]*\/tenants$/;
const WRITES = /\/api\/requests\/\d+\/(actions|priority|comments)$/;
/** undo_approve and form_grow change nothing: any write that gets past the page reaches no server. */
const ANY_API = /^\/api\//;
const SLEEPS = 2;

const TEXTS = `(() => {
  const clean = (t) => String(t || '').replace(/\\s+/g, ' ').trim();
  const root = document.querySelector('main') || document.body;
  const notes = [...root.querySelectorAll('.hint, .err, .toast, [role="alert"], [role="status"]')].map((e) => clean(e.textContent)).filter(Boolean).slice(0, 30);
  return [...notes, clean(root.innerText).slice(0, 3000)];
})()`;

type Page = Awaited<ReturnType<Awaited<ReturnType<typeof puppeteer.launch>>['newPage']>>;

/** Answers or lets through every request of the page; records the ones that matter to the scenario. */
async function intercept(page: Page, scenario: FaultScenario, calls: FaultCall[]): Promise<void> {
  const real = new Map<unknown, FaultCall>();
  let asleep = 0;
  await page.setRequestInterception(true);
  page.on('request', (req) => {
    const { pathname } = new URL(req.url());
    const method = req.method();
    if ((scenario === 'undo_approve' || scenario === 'form_grow') && method !== 'GET' && method !== 'HEAD' && ANY_API.test(pathname)) {
      calls.push({ method, path: pathname, status: 500, served: 'simulated' });
      void req.respond({ status: 500, contentType: 'application/json', body: JSON.stringify({ code: 'FAULT_SIMULATED', message: 'Trình duyệt kiểm tra không gửi thay đổi.' }) });
      return;
    }
    if (scenario === 'form_grow' && method === 'GET' && SLEEPING_TENANTS.test(pathname)) {
      calls.push({ method, path: pathname, status: 200, served: 'simulated' });
      void req.respond({ status: 200, contentType: 'application/json', headers: { 'Cache-Control': 'no-store' }, body: JSON.stringify({ available: true, tenants: [] }) });
      return;
    }
    if (scenario === 'asleep_retry' && method === 'GET' && SLEEPING_TENANTS.test(pathname)) {
      if (asleep < SLEEPS) {
        asleep += 1;
        calls.push({ method, path: pathname, status: 200, served: 'simulated' });
        void req.respond({ status: 200, contentType: 'application/json', headers: { 'Cache-Control': 'no-store' }, body: JSON.stringify({ available: false, reason: 'unreachable', tenants: [] }) });
        return;
      }
      const call: FaultCall = { method, path: pathname, status: 0, served: 'real' };
      calls.push(call);
      real.set(req, call);
    } else if (scenario === 'server_error_rollback' && method !== 'GET' && method !== 'HEAD' && WRITES.test(pathname)) {
      calls.push({ method, path: pathname, status: 500, served: 'simulated' });
      void req.respond({ status: 500, contentType: 'application/json', body: JSON.stringify({ code: 'FAULT_SIMULATED', message: 'Lỗi giả lập trong trình duyệt kiểm tra.' }) });
      return;
    }
    void req.continue();
  });
  page.on('response', (response) => {
    const call = real.get(response.request());
    if (call) call.status = response.status();
  });
}

const ROLLBACK_PROBE = `(() => {
  const chip = document.querySelector('[aria-label^="Mức ưu tiên:"]');
  const select = document.querySelector('select[aria-label="Mức ưu tiên"]');
  return { chip: chip ? chip.getAttribute('aria-label') : '', value: select ? select.value : '' };
})()`;

async function rollbackScenario(page: Page, calls: FaultCall[]): Promise<Pick<FaultObservation, 'facts' | 'rolled_back'>> {
  const facts: FaultObservation['facts'] = {};
  const checks: boolean[] = [];
  const probe = async () => (await page.evaluate(ROLLBACK_PROBE)) as { chip: string; value: string };
  const toasts = async () => (await page.evaluate('[...(window.__faultToasts || [])]')) as string[];
  const before = await probe();
  facts.priority_before = before.chip;
  if (before.value) {
    await page.select('select[aria-label="Mức ưu tiên"]', before.value === 'urgent' ? 'high' : 'urgent');
    await pause(1000);
    facts.priority_shown_while_sending = (await probe()).chip;
    // The change is sent after a 5 second undo window; the server then answers 500.
    await page.waitForFunction('(window.__faultToasts || []).some((t) => !/Hoàn tác/.test(t))', { timeout: 20_000 })
      .then(() => { facts.priority_error_toast_timeout = false; }, () => { facts.priority_error_toast_timeout = true; });
    await pause(1500);
    const after = await probe();
    facts.priority_after = after.chip;
    checks.push(after.chip === before.chip && after.value === before.value);
  } else {
    facts.priority_control = 'none (this role has no priority drop-down)';
  }
  await page.evaluate(`(() => { const t = [...document.querySelectorAll('[role="tab"]')].find((e) => e.textContent.includes('Diễn biến')); if (t) t.click(); })()`);
  const box = 'textarea[aria-label="Nội dung bình luận"]';
  await page.waitForSelector(box, { timeout: 10_000 });
  const text = 'Bình luận kiểm tra lỗi máy chủ.';
  await page.type(box, text);
  await page.evaluate(`(() => { const b = [...document.querySelectorAll('button')].find((e) => e.textContent.trim() === 'Gửi bình luận'); if (b) b.click(); })()`);
  await pause(1000);
  facts.comment_shown_while_sending = (await page.evaluate(`document.body.innerText.includes('đang gửi…')`)) as boolean;
  // The comment also waits out the 5 second undo window before it is sent; the priority's error toast may already be on
  // screen, so wait for the comment's own (simulated) call instead of any error text.
  facts.comment_error_timeout = !(await waitForCall(calls, /\/comments$/, 25_000));
  await pause(1500);
  const restored = (await page.evaluate(`document.querySelector(${JSON.stringify(box)})?.value ?? ''`)) as string;
  const stillSending = (await page.evaluate(`document.body.innerText.includes('đang gửi…')`)) as boolean;
  facts.comment_restored_to_composer = restored === text;
  facts.comment_still_sending = stillSending;
  checks.push(!facts.comment_error_timeout && restored === text && !stillSending);
  facts.error_toasts = (await toasts()).filter((t) => !/Hoàn tác/.test(t));
  return { facts, rolled_back: checks.length > 0 && checks.every(Boolean) };
}

async function asleepScenario(page: Page): Promise<Pick<FaultObservation, 'facts' | 'rolled_back'>> {
  const facts: FaultObservation['facts'] = {};
  facts.retry_hint_seen = await page.waitForFunction(`document.body.innerText.includes(${JSON.stringify(RETRY_HINT)})`, { timeout: LOAD_MS }).then(() => true, () => false);
  facts.retry_hint = (await page.evaluate(`(document.body.innerText.match(/${RETRY_HINT}[^\\n]*/) || [''])[0]`)) as string;
  return { facts, rolled_back: false };
}

export const browserFaultCapture = (binding: Fetcher): FaultCapture => async (url, cookie, viewport, scenario, _project, extra) => {
  const browser = await puppeteer.launch(binding as unknown as Parameters<typeof puppeteer.launch>[0]);
  try {
    const page = await browser.newPage();
    const calls: FaultCall[] = [];
    await page.setViewport(VIEWPORTS[viewport]);
    await page.setCookie({ ...cookie, path: '/', httpOnly: true, secure: true, sameSite: 'Lax' });
    await page.evaluateOnNewDocument(`(() => {
      window.__faultToasts = [];
      document.addEventListener('DOMContentLoaded', () => new MutationObserver(() => {
        document.querySelectorAll('.toast').forEach((e) => { const t = e.textContent.trim(); if (t && !window.__faultToasts.includes(t)) window.__faultToasts.push(t); });
      }).observe(document.documentElement, { childList: true, subtree: true, characterData: true }));
    })()`);
    if (scenario === 'undo_approve' && extra) await page.evaluateOnNewDocument(undoApprovePatch(extra.requestId, extra.submittedActions, extra.approvedActions));
    await intercept(page, scenario, calls);
    let shot: Uint8Array | undefined;
    await page.goto(url, { waitUntil: scenario === 'asleep_retry' || scenario === 'form_grow' ? 'domcontentloaded' : 'networkidle0', timeout: LOAD_MS });
    const take = async () => { shot = new Uint8Array(await page.screenshot({ type: 'png', fullPage: true })); };
    let outcome: Pick<FaultObservation, 'facts' | 'rolled_back'>;
    if (scenario === 'asleep_retry') {
      outcome = await asleepScenario(page);
      shot = new Uint8Array(await page.screenshot({ type: 'png', fullPage: true }));
      outcome.facts.customers_loaded = await page.waitForFunction(`document.body.innerText.includes(${JSON.stringify(CUSTOMERS_LOADED)})`, { timeout: 40_000 }).then(() => true, () => false);
      outcome.facts.customer_options = (await page.evaluate(`[...document.querySelectorAll('main select option')].map((o) => o.textContent.trim()).filter(Boolean).slice(0, 60)`)) as string[];
    } else if (scenario === 'undo_approve') {
      outcome = await undoApproveScenario(page, calls, take);
    } else if (scenario === 'form_grow') {
      outcome = await formGrowScenario(page, async (when) => { if (when === 'after') await take(); });
    } else {
      outcome = await rollbackScenario(page, calls);
    }
    const texts = (await page.evaluate(TEXTS)) as string[];
    const png = shot ?? new Uint8Array(await page.screenshot({ type: 'png', fullPage: true }));
    return { png, seen: { texts, facts: outcome.facts, calls, rolled_back: outcome.rolled_back } };
  } finally {
    await browser.close();
  }
};

export type FaultOutcome = FaultShotResult | { missing: 'request' | 'project' };

/** The path of the scenario's page. */
export const faultPath = (scenario: FaultScenario, requestId: number, projectId: string | null): string =>
  scenario === 'asleep_retry' || scenario === 'form_grow' ? `/new?project=${encodeURIComponent(projectId ?? '')}` : `/r/${requestId}`;

/**
 * Takes the shot. asleep_retry needs a SaaS project (the asked one, or the first); its session is scoped to that project's
 * organisation and may read the form's lists. The capture session is revoked whatever happens.
 */
export async function faultShot(
  env: Env, capture: FaultCapture, requestId: number, role: ShotRole, viewport: ShotViewport, scenario: FaultScenario, projectId: string | null,
): Promise<FaultOutcome> {
  const request = await env.DB.prepare('SELECT r.id, p.org FROM requests r JOIN projects p ON p.id = r.project_id WHERE r.id = ?')
    .bind(requestId).first<{ id: number; org: string }>();
  if (!request) return { missing: 'request' };
  let org = request.org;
  let project: string | null = null;
  const onForm = scenario === 'asleep_retry' || scenario === 'form_grow';
  if (onForm) {
    const row = projectId
      ? await env.DB.prepare("SELECT id, org FROM projects WHERE id = ? AND kind = 'saas'").bind(projectId).first<{ id: string; org: string }>()
      : await env.DB.prepare("SELECT id, org FROM projects WHERE kind = 'saas' AND active = 1 ORDER BY sort, name LIMIT 1").first<{ id: string; org: string }>();
    if (!row) return { missing: 'project' };
    org = row.org;
    project = row.id;
  }
  const account = testAccount(env, role);
  const session = await createCaptureSession(env, account, requestId, org, `Ảnh lỗi ${scenario} (AI) yêu cầu #${requestId}`, onForm);
  const url = `${env.PUBLIC_URL}${faultPath(scenario, requestId, project)}`;
  try {
    const actor = role === 'owner' ? 'owner' : 'partner';
    const extra: FaultExtra = { requestId, submittedActions: availableActions('submitted', actor), approvedActions: availableActions('approved', actor) };
    const { png, seen } = await capture(url, { name: 'rt_session', value: session.token, domain: new URL(env.PUBLIC_URL).hostname }, viewport, scenario, project, extra);
    return { role, account, url, viewport, scenario, project, png, seen };
  } finally {
    await revokeSession(env, session.id);
  }
}
