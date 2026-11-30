import { expect, test } from '@playwright/test';
import { ACCOUNTS, BASE_URL } from './accounts.mjs';

// Models and lanes per account on the owner's account bar (RT-0793): the details form shows what the account runs and
// saves a change that the next load still shows.

test('the owner picks the models of an account on the account bar, at desktop and phone width', async ({ browser }) => {
  for (const viewport of [{ width: 1280, height: 900 }, { width: 400, height: 800 }]) {
    const context = await browser.newContext({ baseURL: BASE_URL, locale: 'vi-VN', viewport });
    await context.addCookies([{ name: 'rt_session', value: ACCOUNTS.owner.token, url: BASE_URL }]);
    const page = await context.newPage();
    await page.goto('/');
    await page.getByRole('button', { name: /Mở thanh tài khoản Claude/ }).click();
    await page.locator(".acct-line").first().click();
    const form = page.getByRole('form', { name: /Chi tiết/ });
    await expect(form.getByText('Mô hình', { exact: true })).toBeVisible();
    const opus = form.getByLabel('Opus');
    const fable = form.getByLabel('Fable');
    await expect(form.getByLabel('Sonnet')).toBeChecked();
    if (!(await fable.isChecked())) await fable.check();
    if (await opus.isChecked()) await opus.uncheck();
    await page.screenshot({ path: `/private/tmp/claude-501/-Users-imac-Projects-RequestTracking/9c97154c-0663-4c59-ad2e-f6be550f006b/scratchpad/rt-account-models-${viewport.width}.png` });
    await form.getByRole('button', { name: 'Lưu' }).click();
    await expect(form.locator('dd', { hasText: 'Fable' })).toBeVisible();
    await page.reload();
    await page.getByRole('button', { name: /Mở thanh tài khoản Claude/ }).click();
    await page.locator(".acct-line").first().click();
    await expect(page.getByRole('form', { name: /Chi tiết/ }).locator('dd', { hasText: 'Fable' })).toBeVisible();
    // Put the account back on its default (Sonnet + Opus) so another journey sees the usual bar.
    const again = page.getByRole('form', { name: /Chi tiết/ });
    await again.getByLabel('Opus').check();
    await again.getByLabel('Fable').uncheck();
    await again.getByRole('button', { name: 'Lưu' }).click();
    await expect(again.locator('dd', { hasText: 'Opus' })).toBeVisible();
    await context.close();
  }
});
