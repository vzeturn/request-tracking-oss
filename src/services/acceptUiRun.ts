import puppeteer from '@cloudflare/puppeteer';
import { resolveTarget, type PlaywrightSpec, type PlaywrightStep } from './acceptanceChecks';

/**
 * Runs a stored playwright acceptance check in the Worker's browser (RT-1473, ADR 0159). Read only: every request that is
 * not GET/HEAD/OPTIONS is aborted, every step URL must be on the project's own hosts (console, http verifiers, the demo of
 * the demo registry), a step that lands off those hosts fails, a fill of a password/OTP/PIN/card/token field is refused,
 * and nothing signs in (a sign-in wall answers not_run). Steps and text are capped; values never leave the run.
 */

export const MAX_UI_STEPS = 20;
const MAX_FIELD = 200;
const STEP_MS = 10_000;
const ACTIONS = new Set<PlaywrightStep['action']>(['goto', 'click', 'fill', 'expect_text', 'expect_visible']);
const SENSITIVE = /pass|mat ?khau|mật ?khẩu|otp|totp|\bpin\b|cvv|card|thẻ|token|secret|cccd|cmnd|api[-_ ]?key/i;
const SIGN_IN = /\/(?:login|signin|sign-in|dang-nhap|auth)(?:\/|$|\?)/i;

export type UiStatus = 'pass' | 'fail' | 'error' | 'not_run';
export interface UiOutcome { status: UiStatus; detail: string }
export interface UiTarget { selector?: string; text?: string }
/** The slice of a browser page a check needs, so the run can be faked in tests. */
export interface UiPage {
  goto(url: string): Promise<number | null>;
  click(target: UiTarget): Promise<void>;
  fill(selector: string, value: string): Promise<void>;
  hasText(text: string): Promise<boolean>;
  visible(selector: string): Promise<boolean>;
  url(): string;
  blockedWrites(): number;
}
export type UiRunner = (spec: PlaywrightSpec, hosts: string[]) => Promise<UiOutcome>;
export interface UiRunOpts { tries?: number; sleep?: (ms: number) => Promise<void> }

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error)).slice(0, 200);
const hostOf = (url: string): string => {
  try {
    return new URL(url).host.toLowerCase();
  } catch {
    return '';
  }
};
const str = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= MAX_FIELD;

/** Re-validates a stored spec before a run; a string is the reason it cannot run. */
export function validateUiSpec(raw: unknown, hosts: string[]): PlaywrightSpec | string {
  if (!raw || typeof raw !== 'object') return 'spec is not an object';
  const s = raw as { url?: unknown; steps?: unknown };
  if (typeof s.url !== 'string') return 'spec has no url';
  const start = resolveTarget(s.url, hosts);
  if ('reason' in start) return `url refused: ${start.reason}`;
  if (!Array.isArray(s.steps) || s.steps.length === 0) return 'spec has no steps';
  if (s.steps.length > MAX_UI_STEPS) return `more than ${MAX_UI_STEPS} steps`;
  const steps: PlaywrightStep[] = [];
  for (const [i, raw] of (s.steps as unknown[]).entries()) {
    const step = (raw ?? {}) as Record<string, unknown>;
    const action = step.action as PlaywrightStep['action'];
    if (!ACTIONS.has(action)) return `step ${i + 1}: unknown action`;
    const out: PlaywrightStep = { action, ...(step.negate === true ? { negate: true } : {}) };
    if (action === 'goto') {
      const target = resolveTarget(typeof step.url === 'string' ? step.url : start.url, hosts);
      if ('reason' in target) return `step ${i + 1}: url refused: ${target.reason}`;
      out.url = target.url;
    } else if (action === 'fill') {
      if (!str(step.selector) || typeof step.value !== 'string' || step.value.length > MAX_FIELD) return `step ${i + 1}: fill needs a selector and a value`;
      if (SENSITIVE.test(step.selector) || SENSITIVE.test(step.value)) return `step ${i + 1}: refuses to fill a sensitive field`;
      Object.assign(out, { selector: step.selector, value: step.value });
    } else if (action === 'expect_text') {
      if (!str(step.text)) return `step ${i + 1}: expect_text needs a text`;
      out.text = step.text;
    } else if (str(step.selector)) out.selector = step.selector;
    else if (action === 'click' && str(step.text)) out.text = step.text;
    else return `step ${i + 1}: ${action} needs a selector${action === 'click' ? ' or a text' : ''}`;
    steps.push(out);
  }
  return { url: start.url, steps };
}

/** The same spec on the demo origin: URLs on the project's hosts keep their path and query, the origin becomes the demo's. */
export function retarget(spec: PlaywrightSpec, demoOrigin: string, hosts: string[]): PlaywrightSpec {
  const move = (url: string): string => {
    try {
      const u = new URL(url);
      return hosts.includes(u.host.toLowerCase()) ? new URL(`${u.pathname}${u.search}`, demoOrigin).toString() : url;
    } catch {
      return url;
    }
  };
  return { url: move(spec.url), steps: spec.steps.map((s) => (s.url ? { ...s, url: move(s.url) } : s)) };
}

async function poll(check: () => Promise<boolean>, want: boolean, opts: Required<UiRunOpts>): Promise<boolean> {
  if (!want) {
    await opts.sleep(1000);
    return !(await check());
  }
  for (let i = 0; i < opts.tries; i++) {
    if (await check()) return true;
    if (i < opts.tries - 1) await opts.sleep(1000);
  }
  return false;
}

/** Runs the steps on a page. A spec must have passed validateUiSpec with the same hosts. */
export async function runUiSpec(spec: PlaywrightSpec, hosts: string[], page: UiPage, given: UiRunOpts = {}): Promise<UiOutcome> {
  const opts: Required<UiRunOpts> = { tries: given.tries ?? 6, sleep: given.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms))) };
  for (const [i, step] of spec.steps.entries()) {
    const n = i + 1;
    if (step.action === 'goto') {
      const url = step.url ?? spec.url;
      let status: number | null;
      try {
        status = await page.goto(url);
      } catch (error) {
        return { status: 'error', detail: `step ${n} (goto ${url}): ${message(error)}` };
      }
      if (status !== null && status >= 400) return { status: 'fail', detail: `step ${n}: ${url} answered ${status}` };
      if (!SIGN_IN.test(new URL(url).pathname) && SIGN_IN.test(hostOf(page.url()) ? new URL(page.url()).pathname : '')) {
        return { status: 'not_run', detail: `step ${n}: ${url} asks to sign in; the acceptance runner never signs in` };
      }
    } else {
      try {
        if (step.action === 'click') await page.click({ ...(step.selector ? { selector: step.selector } : { text: step.text }) });
        else if (step.action === 'fill') await page.fill(step.selector as string, step.value ?? '');
        else {
          const what = step.action === 'expect_text' ? `text "${step.text}"` : `element ${step.selector}`;
          const seen = () => (step.action === 'expect_text' ? page.hasText(step.text as string) : page.visible(step.selector as string));
          if (!(await poll(seen, !step.negate, opts))) return { status: 'fail', detail: `step ${n}: ${what} ${step.negate ? 'is shown but must not be' : 'not shown'}` };
        }
      } catch (error) {
        return { status: 'fail', detail: `step ${n} (${step.action}): ${message(error)}` };
      }
    }
    const host = hostOf(page.url());
    if (host !== '' && !hosts.includes(host)) return { status: 'fail', detail: `step ${n} left the project's hosts (${host})` };
  }
  const blocked = page.blockedWrites();
  return { status: 'pass', detail: `${spec.steps.length} steps passed${blocked > 0 ? `; ${blocked} write request(s) blocked (read-only run)` : ''}` };
}

const clickByText = (text: string): string => `(() => {
  const want = ${JSON.stringify(text)};
  const all = [...document.querySelectorAll('button, a, [role=button], [role=tab], [role=menuitem], label, summary, input[type=submit]')];
  const hit = all.find((e) => (e.innerText || e.value || '').trim() === want) || all.find((e) => (e.innerText || e.value || '').includes(want));
  if (!hit) return false;
  hit.click();
  return true;
})()`;

const visibleScript = (selector: string): string => `(() => {
  const e = document.querySelector(${JSON.stringify(selector)});
  if (!e) return false;
  const r = e.getBoundingClientRect();
  const s = getComputedStyle(e);
  return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none';
})()`;

/** The Worker browser (Browser Rendering binding) as a UiRunner. A browser that cannot start answers not_run, never fail. */
export const browserUiRunner = (binding: Fetcher, opts: UiRunOpts = {}): UiRunner => async (spec, hosts) => {
  let browser: Awaited<ReturnType<typeof puppeteer.launch>>;
  try {
    browser = await puppeteer.launch(binding as unknown as Parameters<typeof puppeteer.launch>[0]);
  } catch (error) {
    console.warn(JSON.stringify({ event: 'acceptance_ui_browser_unavailable', error: message(error) }));
    return { status: 'not_run', detail: `browser not available: ${message(error)}` };
  }
  let blocked = 0;
  try {
    const page = await browser.newPage();
    await page.setRequestInterception(true);
    page.on('request', (req) => {
      const verb = req.method().toUpperCase();
      if (verb === 'GET' || verb === 'HEAD' || verb === 'OPTIONS') void req.continue();
      else {
        blocked += 1;
        void req.abort();
      }
    });
    const settle = () => new Promise((r) => setTimeout(r, 800));
    const port: UiPage = {
      goto: async (url) => (await page.goto(url, { waitUntil: 'networkidle2', timeout: STEP_MS }))?.status() ?? null,
      click: async (t) => {
        if (t.selector) {
          await page.waitForSelector(t.selector, { timeout: STEP_MS });
          await page.click(t.selector);
        } else if (!(await page.evaluate(clickByText(t.text ?? '')))) throw new Error(`no clickable element with text "${t.text}"`);
        await settle();
      },
      fill: async (selector, value) => {
        await page.waitForSelector(selector, { timeout: STEP_MS });
        await page.type(selector, value);
      },
      hasText: async (text) => Boolean(await page.evaluate(`document.body ? document.body.innerText.includes(${JSON.stringify(text)}) : false`)),
      visible: async (selector) => Boolean(await page.evaluate(visibleScript(selector))),
      url: () => page.url(),
      blockedWrites: () => blocked,
    };
    return await runUiSpec(spec, hosts, port, opts);
  } catch (error) {
    return { status: 'error', detail: `browser run failed: ${message(error)}` };
  } finally {
    await browser.close().catch((error: unknown) => console.error(JSON.stringify({ event: 'acceptance_ui_browser_close_failed', error: message(error) })));
  }
};

/** The https origin of the project's enabled demo (demo registry), or '' when it has none. */
export async function demoOrigin(db: D1Database, projectId: string): Promise<string> {
  const row = await db.prepare('SELECT spec FROM project_demos WHERE project_id = ? AND enabled = 1').bind(projectId).first<{ spec: string }>();
  if (!row) return '';
  try {
    const url = new URL(String((JSON.parse(row.spec) as { base_url?: unknown }).base_url ?? ''));
    return url.protocol === 'https:' ? url.origin : '';
  } catch (error) {
    console.warn(JSON.stringify({ event: 'acceptance_demo_unreadable', project: projectId, error: message(error) }));
    return '';
  }
}
