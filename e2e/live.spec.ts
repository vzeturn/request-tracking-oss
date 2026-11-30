import type { Page } from '@playwright/test';
import { expect, pageAs, submitAsPartner, test, vi } from './fixtures';

// Live updates (RT-0366, ADR 0062): a change made in one window shows in another within 3 seconds, without a reload.

const LIVE_MS = 3_000;

/** Opens a page and waits until its live stream answered, so no change made right after is missed. */
async function openLive(page: Page, path: string): Promise<void> {
  const stream = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/live' && response.status() === 200);
  await page.goto(path);
  await stream;
}

test('two windows on one request: an approval in one shows in the other without reload', async ({ browser }) => {
  const { id } = await submitAsPartner(browser, 'Đồng bộ trạng thái giữa hai cửa sổ');
  const partner = await pageAs(browser, 'partner');
  await openLive(partner, `/r/${id}`);
  const status = (page: Page, label: string) => page.getByRole('img', { name: new RegExp(`· ${label}:`) });
  await expect(status(partner, 'Chờ duyệt')).toBeVisible();
  await partner.screenshot({ path: 'test-results/l1-window2-before.png', animations: 'disabled' });
  let reloaded = false;
  partner.on('framenavigated', (frame) => { if (frame === partner.mainFrame()) reloaded = true; });

  const owner = await pageAs(browser, 'owner');
  await owner.goto(`/r/${id}`);
  await owner.getByRole('complementary').getByRole('button', { name: vi('Duyệt') }).click();
  const dialog = owner.getByRole('dialog');
  // The owner's approval reaches the server after the 5 second "Hoàn tác" window (RT-0366 L2); live timing counts from there.
  const sent = owner.waitForResponse((r) => /\/actions$/.test(r.url()) && r.request().method() === 'POST');
  await dialog.getByRole('button', { name: vi('Duyệt') }).click();
  await expect(dialog).toBeHidden();
  await sent;
  const sentAt = Date.now();

  await expect(status(partner, 'Chờ bắt đầu')).toBeVisible({ timeout: LIVE_MS });
  const latency = Date.now() - sentAt;
  test.info().annotations.push({ type: 'latency_ms', description: String(latency) });
  expect(latency).toBeLessThan(LIVE_MS);
  await expect(partner.getByText('Chủ dự án vừa cập nhật')).toBeVisible({ timeout: LIVE_MS });
  expect(reloaded).toBe(false);
  // Evidence for the owner: window 1 after approving, window 2 updated by itself.
  await owner.screenshot({ path: 'test-results/l1-window1-approved.png', animations: 'disabled' });
  await partner.screenshot({ path: 'test-results/l1-window2-after.png', animations: 'disabled' });
});

test('the request list shows a new request without reload', async ({ browser }) => {
  const owner = await pageAs(browser, 'owner');
  await openLive(owner, '/');
  const title = 'Yêu cầu mới hiện ngay trên danh sách';
  await expect(owner.getByRole('link', { name: new RegExp(title) })).toHaveCount(0);
  await submitAsPartner(browser, title);
  await expect(owner.getByRole('link', { name: new RegExp(title) })).toBeVisible({ timeout: LIVE_MS });
  await owner.screenshot({ path: 'test-results/l1-list-live.png', animations: 'disabled' });
});
