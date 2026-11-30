import type puppeteer from '@cloudflare/puppeteer';
import type { FaultCall, FaultObservation } from './faultShot';

/**
 * Two more flows of the fault tool (RT-0439, for RT-0366 L2 and L5), run in the tool's own headless browser only:
 *
 * - undo_approve: the request page is shown as if the request were still waiting for approval (the page's own fetch is
 *   patched in the test browser), "Duyệt" is pressed, then "Hoàn tác"; after the 5 second window nothing must have been
 *   sent. A second approval is left alone and the time until the page sends it is measured. Every approval the page
 *   sends is answered inside the browser: nothing reaches the server, the request's real status never changes.
 * - form_grow: the edit form's "Chi tiết thêm" text box is measured before and after eight lines are typed in.
 *   Nothing is submitted.
 *
 * The form only edits an existing request since RT-1690 (new requests go through the chat), so the form scenarios open
 * /r/<id>/edit with the request shown as still editable in the test browser only (editablePatch).
 */

type Page = Awaited<ReturnType<Awaited<ReturnType<typeof puppeteer.launch>>['newPage']>>;
type Outcome = Pick<FaultObservation, 'facts' | 'rolled_back'>;

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const UNDO_WINDOW_MS = 5_000;

/** In-page fetch patch for undo_approve: the request reads as "submitted", an approval is answered locally. */
export function undoApprovePatch(requestId: number, submittedActions: readonly string[], approvedActions: readonly string[]): string {
  return `(() => {
    const detail = new RegExp('/api/requests/${requestId}$');
    const act = new RegExp('/api/requests/${requestId}/actions$');
    window.__approveCalls = [];
    let last = null;
    const original = window.fetch.bind(window);
    const reply = (body) => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
    window.fetch = async (input, init) => {
      const url = new URL(typeof input === 'string' || input instanceof URL ? String(input) : input.url, location.href);
      const method = String((init && init.method) || (input && typeof input === 'object' && 'method' in input ? input.method : 'GET')).toUpperCase();
      if (method === 'POST' && act.test(url.pathname)) {
        window.__approveCalls.push({ at: Date.now(), path: url.pathname });
        return reply({ ...(last || {}), status: 'approved', actions: ${JSON.stringify(approvedActions)} });
      }
      const response = await original(input, init);
      if (method === 'GET' && detail.test(url.pathname) && response.ok) {
        const data = await response.clone().json();
        last = { ...data, status: 'submitted', can_edit: false, actions: ${JSON.stringify(submittedActions)} };
        return reply(last);
      }
      return response;
    };
  })()`;
}

/** In-page fetch patch for the form scenarios: the request reads as editable, so the edit form opens whatever its real status. */
export function editablePatch(requestId: number): string {
  return `(() => {
    const detail = new RegExp('/api/requests/${requestId}$');
    const original = window.fetch.bind(window);
    window.fetch = async (input, init) => {
      const url = new URL(typeof input === 'string' || input instanceof URL ? String(input) : input.url, location.href);
      const method = String((init && init.method) || (input && typeof input === 'object' && 'method' in input ? input.method : 'GET')).toUpperCase();
      const response = await original(input, init);
      if (method !== 'GET' || !detail.test(url.pathname) || !response.ok) return response;
      const data = await response.clone().json();
      return new Response(JSON.stringify({ ...data, can_edit: true }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    };
  })()`;
}

const STATUS_PROBE = `(() => {
  const labels = [...document.querySelectorAll('[role="img"][aria-label]')].map((e) => e.getAttribute('aria-label') || '');
  const status = labels.find((l) => /· (Chờ duyệt|Chờ bắt đầu|Đã duyệt)/.test(l)) || '';
  return status;
})()`;

const CLICK_APPROVE = `(() => {
  const outside = [...document.querySelectorAll('button')].filter((b) => !b.closest('[role="dialog"]') && b.textContent.trim() === 'Duyệt');
  if (!outside.length) return false;
  outside[0].click();
  return true;
})()`;

const CONFIRM_APPROVE = `(() => {
  const dialog = document.querySelector('[role="dialog"]');
  const button = dialog && [...dialog.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Duyệt');
  if (!button) return false;
  button.click();
  return true;
})()`;

/** The toast's own button: its text starts with "Hoàn tác" and is short (a comment quoting the words is not it). */
const UNDO_BUTTON = `[...document.querySelectorAll('button')].filter((e) => { const t = e.textContent.trim(); return /^Hoàn tác/.test(t) && t.length < 40; }).pop()`;
const UNDO_TEXT = `(() => { const b = ${UNDO_BUTTON}; return b ? b.textContent.trim() : ''; })()`;
const CLICK_UNDO = `(() => { const b = ${UNDO_BUTTON}; if (b) b.click(); return !!b; })()`;
const SENT = `(window.__approveCalls || []).map((c) => c.at)`;

async function approveOnce(page: Page, note: string): Promise<{ opened: boolean; confirmed: boolean; at: number }> {
  const opened = (await page.evaluate(CLICK_APPROVE)) as boolean;
  if (!opened) return { opened, confirmed: false, at: Date.now() };
  await page.waitForSelector('[role="dialog"] textarea', { timeout: 10_000 });
  await page.type('[role="dialog"] textarea', note);
  const at = Date.now();
  const confirmed = (await page.evaluate(CONFIRM_APPROVE)) as boolean;
  return { opened, confirmed, at };
}

/** Returns the facts and, as `rolled_back`, whether the undo restored the page and nothing was sent. The picture is the toast. */
export async function undoApproveScenario(page: Page, calls: readonly FaultCall[], shoot: () => Promise<void>): Promise<Outcome> {
  const facts: FaultObservation['facts'] = {};
  facts.status_before = (await page.evaluate(STATUS_PROBE)) as string;
  const first = await approveOnce(page, 'AI kiểm tra nút Hoàn tác.');
  facts.approve_button_found = first.opened;
  if (!first.confirmed) {
    facts.approve_control = 'none (no "Duyệt" button for this role)';
    return { facts, rolled_back: false };
  }
  await pause(700);
  facts.status_shown_at_once = (await page.evaluate(STATUS_PROBE)) as string;
  facts.undo_button_text = (await page.evaluate(UNDO_TEXT)) as string;
  await shoot();
  await page.mouse.move(0, 0); // a toast under the pointer pauses its clock
  facts.undo_pressed = (await page.evaluate(CLICK_UNDO)) as boolean;
  await pause(500);
  facts.status_after_undo = (await page.evaluate(STATUS_PROBE)) as string;
  await pause(UNDO_WINDOW_MS + 1_500);
  const sentAfterUndo = ((await page.evaluate(SENT)) as number[]).length;
  facts.approvals_sent_after_undo = sentAfterUndo;
  facts.status_after_window = (await page.evaluate(STATUS_PROBE)) as string;
  const undone = facts.undo_pressed === true && sentAfterUndo === 0 && facts.status_after_undo === facts.status_before;

  // Second approval, left alone: the page should send it once the 5 second window is over.
  const second = await approveOnce(page, 'AI kiểm tra gửi sau 5 giây.');
  if (second.confirmed) {
    await page.waitForFunction(`(window.__approveCalls || []).some((c) => c.at >= ${second.at})`, { timeout: 15_000 }).catch(() => undefined);
    const sent = ((await page.evaluate(SENT)) as number[]).filter((at) => at >= second.at);
    facts.second_approval_sent = sent.length > 0;
    facts.second_approval_sent_after_ms = sent.length ? (sent[0] ?? second.at) - second.at : -1;
    await pause(800);
    facts.status_after_send = (await page.evaluate(STATUS_PROBE)) as string;
  }
  facts.writes_that_reached_network = calls.filter((c) => c.method !== 'GET').length;
  return { facts, rolled_back: undone };
}

const BOX = '[role="dialog"] textarea.textarea';
const HEIGHT = `(() => { const b = document.querySelector(${JSON.stringify(BOX)}); return b ? Math.round(b.getBoundingClientRect().height) : -1; })()`;
const CLICK_TEXT = (pattern: string) => `(() => { const b = [...document.querySelectorAll('button')].find((e) => ${pattern}.test(e.textContent.trim())); if (b) b.click(); return !!b; })()`;

export async function formGrowScenario(page: Page, shoot: (when: 'before' | 'after') => Promise<void>): Promise<Outcome> {
  const facts: FaultObservation['facts'] = {};
  await page.waitForFunction(`[...document.querySelectorAll('button')].some((b) => b.textContent.trim() === 'Tiếp tục')`, { timeout: 20_000 });
  facts.next_pressed = (await page.evaluate(CLICK_TEXT('/^Tiếp tục$/'))) as boolean;
  await page.waitForFunction(`[...document.querySelectorAll('button')].some((b) => /Thêm chi tiết/.test(b.textContent))`, { timeout: 15_000 });
  facts.more_details_pressed = (await page.evaluate(CLICK_TEXT('/Thêm chi tiết/'))) as boolean;
  await page.waitForSelector(BOX, { timeout: 10_000 });
  facts.native_field_sizing = (await page.evaluate(`CSS.supports('field-sizing', 'content')`)) as boolean;
  const before = (await page.evaluate(HEIGHT)) as number;
  facts.height_before_px = before;
  await shoot('before');
  await page.focus(BOX);
  const lines = Array.from({ length: 8 }, (_, i) => `Dòng nội dung số ${i + 1}`);
  for (const [i, line] of lines.entries()) {
    await page.keyboard.type(line);
    if (i < lines.length - 1) await page.keyboard.press('Enter');
  }
  await pause(500);
  const after = (await page.evaluate(HEIGHT)) as number;
  facts.lines_typed = lines.length;
  facts.height_after_px = after;
  facts.grew_px = after - before;
  facts.max_height_css = (await page.evaluate(`getComputedStyle(document.querySelector(${JSON.stringify(BOX)})).maxHeight`)) as string;
  await shoot('after');
  return { facts, rolled_back: false };
}
