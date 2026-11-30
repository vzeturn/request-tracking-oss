import { test as base, expect, type Browser, type Page, type APIRequestContext } from '@playwright/test';
import { ACCOUNTS, BASE_URL, MCP_TOKEN } from './accounts.mjs';

export type Who = keyof typeof ACCOUNTS;

/** A page signed in as one test account (its session cookie, as after a real sign-in). */
export async function pageAs(browser: Browser, who: Who): Promise<Page> {
  const context = await browser.newContext({ baseURL: BASE_URL, locale: 'vi-VN' });
  await context.addCookies([{ name: 'rt_session', value: ACCOUNTS[who].token, url: BASE_URL }]);
  return context.newPage();
}

/** One MCP tool call as the coding agent, the way the agent on a machine reaches the hub. */
export async function agentCall(request: APIRequestContext, name: string, args: Record<string, unknown>): Promise<unknown> {
  const response = await request.post(`${BASE_URL}/mcp`, {
    headers: { Authorization: `Bearer ${MCP_TOKEN}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    data: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
  });
  expect(response.ok()).toBe(true);
  const body = await response.json() as { result?: { isError?: boolean; content?: Array<{ text?: string }> } };
  expect(body.result?.isError, body.result?.content?.[0]?.text).toBeFalsy();
  return JSON.parse(body.result?.content?.[0]?.text ?? 'null');
}

/** Creates a request through the API as the partner (for journeys that start after submission). */
export async function submitAsPartner(browser: Browser, title: string): Promise<{ id: number; code: string }> {
  const page = await pageAs(browser, 'partner');
  const response = await page.request.post('/api/requests', {
    data: {
      project_id: 'pad-order', type: 'feature', priority: 'normal', title,
      description: 'Bếp cần phiếu in riêng cho từng món để dán lên đĩa khi ra món.',
    },
  });
  expect(response.ok(), await response.text()).toBe(true);
  const created = await response.json() as { id: number; code: string };
  await page.context().close();
  return { id: created.id, code: created.code };
}

/** Creates `count` requests through the API as the partner, ten at a time; the titles are `${prefix} ${n}`. */
export async function seedRequests(browser: Browser, count: number, prefix: string): Promise<void> {
  const page = await pageAs(browser, 'partner');
  for (let start = 0; start < count; start += 10) {
    await Promise.all(Array.from({ length: Math.min(10, count - start) }, async (_, i) => {
      const response = await page.request.post('/api/requests', {
        data: {
          project_id: 'pad-order', type: 'feature', priority: 'normal', title: `${prefix} ${start + i}`,
          description: 'Dữ liệu mẫu để kiểm tra danh sách yêu cầu dài, phân trang và nhóm theo trạng thái.',
        },
      });
      expect(response.ok(), await response.text()).toBe(true);
    }));
  }
  await page.context().close();
}

/**
 * Accessible name of a bilingual label (RT-0996) whose Vietnamese is `vi`: "Approve Duyệt" ends with "Duyệt" (whatever joins the two layers); a control
 * that is still one-language ("Duyệt") matches too. Use it where a test once asked for the exact Vietnamese name.
 */
export const vi = (text: string): RegExp => new RegExp(`${text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`);

export const test = base;
export { expect };
