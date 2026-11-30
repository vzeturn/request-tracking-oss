import { expect, pageAs, test } from './fixtures';

// Installable app (RT-0366 L4): the manifest is linked and served, and the service worker takes control.

test('the app is installable: manifest served, service worker active, notification card shown', async ({ browser }) => {
  const page = await pageAs(browser, 'partner');
  await page.goto('/app');
  const href = await page.locator('link[rel="manifest"]').getAttribute('href');
  const manifest = await (await page.request.get(href!)).json() as { name: string; short_name: string; icons: { purpose: string; sizes: string }[] };
  expect(manifest).toMatchObject({ name: 'Request Tracking', short_name: 'RT' });
  expect(manifest.icons.map((i) => `${i.purpose}:${i.sizes}`)).toEqual(expect.arrayContaining(['any:192x192', 'any:512x512', 'maskable:512x512']));
  const scope = await page.evaluate(async () => (await navigator.serviceWorker.ready).scope);
  expect(new URL(scope).pathname).toBe('/');
  await expect(page.getByRole('heading', { name: 'Ứng dụng & thông báo' })).toBeVisible();
  // Install card: a button when the browser offers one, otherwise the manual steps.
  const install = page.locator('section', { has: page.getByRole('heading', { name: 'Cài ứng dụng' }) });
  await expect(install).toBeVisible();
  await expect(install.getByRole('button', { name: 'Cài ứng dụng' }).or(install.getByText('Mở menu trình duyệt'))).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Thông báo trên thiết bị' })).toBeVisible();
  // Headless Chromium reports notifications as blocked whatever is granted, so the card must say so plainly.
  const card = page.locator('section', { has: page.getByRole('heading', { name: 'Thông báo trên thiết bị' }) });
  await expect(card.getByRole('status')).toHaveText(/đã chặn thông báo|chưa nhận thông báo/);
  await page.context().close();
});
