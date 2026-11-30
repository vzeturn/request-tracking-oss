import type { Page } from '@playwright/test';
import { expect, pageAs, submitAsPartner, test } from './fixtures';

// RT-0366 L5: the form's text boxes grow with their content and it retries by itself while the project's machine
// sleeps. Since RT-1690 the form only edits an existing request; new requests are collected by the chat.

const tenantsUrl = /\/api\/projects\/pad-order\/tenants$/;

/** Opens the edit form of a fresh PDA Order request (a SaaS project, so the form asks which customer). */
async function openEdit(page: Page, id: number): Promise<void> {
  await page.goto(`/r/${id}/edit`);
  await expect(page.getByRole('combobox', { name: 'Dự án' })).toHaveValue('pad-order');
}

test('old /new, /voice and /documents links land on the chat, the only way to start a request (RT-1690)', async ({ browser }) => {
  const page = await pageAs(browser, 'partner');
  await page.goto('/new?project=pad-order');
  await expect(page).toHaveURL(/\/chat\?project=pad-order$/);
  await expect(page.getByRole('heading', { level: 1, name: 'Tạo yêu cầu bằng chat' })).toBeVisible();
  await expect(page.getByText(/Dự án: Acme PDA Order/)).toBeVisible();
  await page.goto('/');
  await expect(page.getByRole('link', { name: /Nói để tạo$/ })).toHaveCount(0);
  await expect(page.getByRole('link', { name: /Từ tài liệu$/ })).toHaveCount(0);
  await page.getByRole('main').getByRole('link', { name: /Tạo yêu cầu$/ }).click();
  await expect(page).toHaveURL(/\/chat$/);
  await expect(page.locator('a[href="/new"]')).toHaveCount(0);
  for (const old of ['/voice', '/documents']) {
    await page.goto(old);
    await expect(page).toHaveURL(/\/chat$/);
    await expect(page.getByRole('heading', { level: 1, name: 'Tạo yêu cầu bằng chat' })).toBeVisible();
  }
});

test('a text box grows with what is typed into it', async ({ browser }) => {
  const { id } = await submitAsPartner(browser, 'Kiểm tra ô văn bản tự giãn');
  const page = await pageAs(browser, 'partner');
  await page.route(tenantsUrl, (route) => route.fulfill({ json: { available: true, tenants: [] } }));
  await openEdit(page, id);
  await page.getByRole('button', { name: 'Tiếp tục' }).click();
  await page.getByRole('button', { name: /Thêm chi tiết/ }).click();
  const box = page.getByRole('dialog').locator('textarea.textarea').first();
  await expect(box).toBeVisible();
  const before = (await box.boundingBox())?.height ?? 0;
  await page.screenshot({ path: 'test-results/l5-textarea-before.png' });
  await box.fill(Array.from({ length: 8 }, (_, i) => `Dòng nội dung số ${i + 1}`).join('\n'));
  await expect.poll(async () => (await box.boundingBox())?.height ?? 0).toBeGreaterThan(before + 40);
  await page.screenshot({ path: 'test-results/l5-textarea-after.png' });
});

test('while the project\'s machine sleeps the customer list is retried by itself until it answers', async ({ browser }) => {
  const { id } = await submitAsPartner(browser, 'Kiểm tra thử lại danh sách khách hàng');
  const page = await pageAs(browser, 'partner');
  let calls = 0;
  await page.route(tenantsUrl, (route) => {
    calls += 1;
    if (calls <= 2) return route.fulfill({ json: { available: false, reason: 'unreachable', tenants: [] } });
    return route.fulfill({ json: { available: true, tenants: [{ tenant_id: 't1', name: 'Khách thử nghiệm' }] } });
  });
  await openEdit(page, id);
  await expect(page.getByText(/Máy dự án đang ngủ, đang thử lại/)).toBeVisible();
  await page.getByText(/Máy dự án đang ngủ, đang thử lại/).scrollIntoViewIfNeeded();
  await page.screenshot({ path: 'test-results/l5-retry.png', animations: 'disabled' });
  await expect(page.getByText('Bỏ trống nếu yêu cầu áp dụng cho cả platform.')).toBeVisible({ timeout: 30_000 });
  expect(calls).toBeGreaterThanOrEqual(3);
  await expect(page.getByRole('option', { name: 'Khách thử nghiệm' })).toBeAttached();
});
