import type { Page } from '@playwright/test';
import { expect, pageAs, test } from './fixtures';

// RT-0366 L5: the request form's text boxes grow with their content, it retries by itself while the project's machine
// sleeps, and the two AI shortcuts are one tap away.

/** Opens /new and picks the PDA Order project (a long project list is a select) (a SaaS project, so the form asks which customer). */
async function openForm(page: Page): Promise<void> {
  await page.goto('/new');
  await page.getByRole('combobox', { name: 'Dự án' }).selectOption('pad-order');
  await expect(page.getByLabel('Khách hàng (tenant)')).toBeVisible();
}

const tenantsUrl = /\/api\/projects\/pad-order\/tenants$/;

test('the AI shortcuts "Nói để tạo" and "Từ tài liệu" are on the form and on the list', async ({ browser }) => {
  const page = await pageAs(browser, 'partner');
  await page.goto('/new');
  await expect(page).toHaveURL(/\/new$/);
  await expect(page.getByRole('link', { name: /Nói để tạo/ })).toBeVisible();
  await expect(page.getByRole('link', { name: /Từ tài liệu/ })).toBeVisible();
  await page.goto('/');
  await expect(page.getByRole('link', { name: 'Nói để tạo' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Từ tài liệu' })).toBeVisible();
});

test('a text box grows with what is typed into it', async ({ browser }) => {
  const page = await pageAs(browser, 'partner');
  await page.route(tenantsUrl, (route) => route.fulfill({ json: { available: true, tenants: [] } }));
  await openForm(page);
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
  const page = await pageAs(browser, 'partner');
  let calls = 0;
  await page.route(tenantsUrl, (route) => {
    calls += 1;
    if (calls <= 2) return route.fulfill({ json: { available: false, reason: 'unreachable', tenants: [] } });
    return route.fulfill({ json: { available: true, tenants: [{ tenant_id: 't1', name: 'Khách thử nghiệm' }] } });
  });
  await page.goto('/new');
  await page.getByRole('combobox', { name: 'Dự án' }).selectOption('pad-order');
  await expect(page.getByText(/Máy dự án đang ngủ, đang thử lại/)).toBeVisible();
  await page.getByText(/Máy dự án đang ngủ, đang thử lại/).scrollIntoViewIfNeeded();
  await page.screenshot({ path: 'test-results/l5-retry.png', animations: 'disabled' });
  await expect(page.getByText('Bỏ trống nếu yêu cầu áp dụng cho cả platform.')).toBeVisible({ timeout: 30_000 });
  expect(calls).toBeGreaterThanOrEqual(3);
  await expect(page.getByRole('option', { name: 'Khách thử nghiệm' })).toBeAttached();
});
