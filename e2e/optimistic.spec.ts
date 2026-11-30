import type { Page } from '@playwright/test';
import { expect, pageAs, submitAsPartner, test, vi } from './fixtures';

// RT-0366 L2: a change shows at once, waits 5 seconds for "Hoàn tác", and only then reaches the server.

const status = (page: Page, label: string) => page.getByRole('img', { name: new RegExp(`· ${label}:`) });

/** Opens the Duyệt dialog from the side panel and confirms it; the dialog closes and the page already shows the result. */
async function approve(page: Page): Promise<void> {
  await page.getByRole('complementary').getByRole('button', { name: vi('Duyệt') }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('textbox').first().fill('Làm trong đợt này.');
  await dialog.getByRole('button', { name: vi('Duyệt') }).click();
  await expect(dialog).toBeHidden();
}

const isAction = (url: string, method: string) => /\/api\/requests\/\d+\/actions$/.test(url) && method === 'POST';

test('approve shows at once and "Hoàn tác" restores it without a server call', async ({ browser }) => {
  const { id } = await submitAsPartner(browser, 'Hoàn tác việc duyệt yêu cầu');
  const page = await pageAs(browser, 'owner');
  const sent: string[] = [];
  page.on('request', (request) => { if (isAction(request.url(), request.method())) sent.push(request.url()); });
  await page.goto(`/r/${id}`);
  await expect(status(page, 'Chờ duyệt')).toBeVisible();

  await approve(page);
  await expect(status(page, 'Chờ bắt đầu')).toBeVisible();
  const undo = page.getByRole('button', { name: /Hoàn tác/ });
  await expect(undo).toBeVisible();
  await page.screenshot({ path: 'test-results/l2-undo-toast.png', animations: 'disabled', fullPage: true });
  await undo.focus();
  await page.keyboard.press('Enter');

  await expect(status(page, 'Chờ duyệt')).toBeVisible();
  await expect(undo).toBeHidden();
  await page.waitForTimeout(6_000);
  expect(sent).toEqual([]);
  await page.reload();
  await expect(status(page, 'Chờ duyệt')).toBeVisible();
});

test('approve is sent after 5 seconds and survives a reload', async ({ browser }) => {
  const { id } = await submitAsPartner(browser, 'Duyệt yêu cầu sau năm giây');
  const page = await pageAs(browser, 'owner');
  await page.goto(`/r/${id}`);
  const answered = page.waitForResponse((response) => isAction(response.url(), response.request().method()));
  const startedAt = Date.now();
  await approve(page);
  await expect(status(page, 'Chờ bắt đầu')).toBeVisible();
  expect((await answered).ok()).toBe(true);
  expect(Date.now() - startedAt).toBeGreaterThanOrEqual(4_500);
  await expect(page.getByRole('button', { name: /Hoàn tác/ })).toBeHidden();
  await page.reload();
  await expect(status(page, 'Chờ bắt đầu')).toBeVisible();
});

test('a comment appears at once as "đang gửi" and becomes normal once the server confirmed it', async ({ browser }) => {
  const { id } = await submitAsPartner(browser, 'Bình luận có năm giây hoàn tác');
  const page = await pageAs(browser, 'partner');
  await page.goto(`/r/${id}`);
  await page.getByRole('tab', { name: 'Diễn biến' }).click();
  await page.getByRole('textbox', { name: 'Nội dung bình luận' }).fill('Em bổ sung: cần cả chi nhánh 2.');
  await page.getByRole('button', { name: 'Gửi bình luận' }).click();
  await expect(page.getByText('Em bổ sung: cần cả chi nhánh 2.')).toBeVisible();
  await expect(page.getByText('đang gửi…')).toBeVisible();
  await expect(page.getByText('đang gửi…')).toBeHidden({ timeout: 15_000 });
  await page.reload();
  await expect(page.getByText('Em bổ sung: cần cả chi nhánh 2.')).toBeVisible();
});

const priorityChip = (page: Page, label: string) => page.getByRole('img', { name: `Mức ưu tiên: ${label}` });
const isPriority = (url: string, method: string) => /\/api\/requests\/\d+\/priority$/.test(url) && method === 'PATCH';

test('priority changes at once; "Hoàn tác" restores it with no server call; otherwise it is saved after 5 seconds', async ({ browser }) => {
  const { id } = await submitAsPartner(browser, 'Đổi mức ưu tiên có hoàn tác');
  const page = await pageAs(browser, 'owner');
  const sent: string[] = [];
  page.on('request', (request) => { if (isPriority(request.url(), request.method())) sent.push(request.url()); });
  await page.goto(`/r/${id}`);
  const picker = page.getByRole('combobox', { name: 'Mức ưu tiên' });
  await expect(priorityChip(page, 'Bình thường')).toBeVisible();

  await picker.selectOption('urgent');
  await expect(priorityChip(page, 'Khẩn cấp')).toBeVisible();
  await page.getByRole('button', { name: /Hoàn tác/ }).click();
  await page.mouse.move(0, 0); // a toast under the pointer pauses its clock (hover), so keep the pointer away
  await expect(priorityChip(page, 'Bình thường')).toBeVisible();
  await page.waitForTimeout(6_000);
  expect(sent).toEqual([]);

  const answered = page.waitForResponse((response) => isPriority(response.url(), response.request().method()));
  await picker.selectOption('high');
  await expect(priorityChip(page, 'Cao')).toBeVisible();
  expect((await answered).ok()).toBe(true);
  await page.reload();
  await expect(priorityChip(page, 'Cao')).toBeVisible();
});

test('undoing a comment removes it from the timeline and gives its text back to the composer', async ({ browser }) => {
  const { id } = await submitAsPartner(browser, 'Hoàn tác bình luận');
  const page = await pageAs(browser, 'partner');
  const sent: string[] = [];
  page.on('request', (request) => { if (/\/comments$/.test(request.url()) && request.method() === 'POST') sent.push(request.url()); });
  await page.goto(`/r/${id}`);
  await page.getByRole('tab', { name: 'Diễn biến' }).click();
  const box = page.getByRole('textbox', { name: 'Nội dung bình luận' });
  await box.fill('Viết nhầm, xin rút lại.');
  await page.getByRole('button', { name: 'Gửi bình luận' }).click();
  await expect(page.getByText('đang gửi…')).toBeVisible();
  await page.getByRole('button', { name: /Hoàn tác/ }).click();
  await expect(page.getByText('đang gửi…')).toBeHidden();
  await expect(box).toHaveValue('Viết nhầm, xin rút lại.');
  await page.waitForTimeout(6_000);
  expect(sent).toEqual([]);
});

test('a server error puts the state back, says why, and returns the typed comment', async ({ browser }) => {
  const { id } = await submitAsPartner(browser, 'Lỗi máy chủ khi duyệt');
  const page = await pageAs(browser, 'owner');
  await page.route(/\/api\/requests\/\d+\/actions$/, (route) => route.fulfill({
    status: 500, contentType: 'application/json', body: JSON.stringify({ code: 'BOOM', message: 'Máy chủ đang gặp sự cố, thử lại sau.' }),
  }));
  await page.goto(`/r/${id}`);
  await approve(page);
  await expect(status(page, 'Chờ bắt đầu')).toBeVisible();
  await expect(page.getByText('Máy chủ đang gặp sự cố, thử lại sau.')).toBeVisible({ timeout: 10_000 });
  await expect(status(page, 'Chờ duyệt')).toBeVisible();
  await page.screenshot({ path: 'test-results/l2-error-rollback.png' });

  // The priority change rolls back the same way: shown at once, refused by the server after the 5 second window.
  await page.route(/\/api\/requests\/\d+\/priority$/, (route) => route.fulfill({
    status: 500, contentType: 'application/json', body: JSON.stringify({ code: 'BOOM', message: 'Không đổi được mức ưu tiên.' }),
  }));
  await page.getByRole('combobox', { name: 'Mức ưu tiên' }).selectOption('urgent');
  await expect(priorityChip(page, 'Khẩn cấp')).toBeVisible();
  await expect(page.getByText('Không đổi được mức ưu tiên.')).toBeVisible({ timeout: 15_000 });
  await expect(priorityChip(page, 'Bình thường')).toBeVisible();

  await page.route(/\/api\/requests\/\d+\/comments$/, (route) => route.fulfill({
    status: 500, contentType: 'application/json', body: JSON.stringify({ code: 'BOOM', message: 'Không gửi được bình luận.' }),
  }));
  await page.getByRole('tab', { name: 'Diễn biến' }).click();
  const box = page.getByRole('textbox', { name: 'Nội dung bình luận' });
  await box.fill('Bình luận sẽ bị từ chối.');
  await page.getByRole('button', { name: 'Gửi bình luận' }).click();
  await expect(page.getByText('Không gửi được bình luận.')).toBeVisible({ timeout: 10_000 });
  await expect(box).toHaveValue('Bình luận sẽ bị từ chối.');
  await expect(page.getByText('đang gửi…')).toBeHidden();
});

test('hovering the toast pauses the countdown and Ctrl+Z takes back the latest change', async ({ browser }) => {
  const { id } = await submitAsPartner(browser, 'Tạm dừng và Ctrl+Z');
  const page = await pageAs(browser, 'owner');
  const sent: string[] = [];
  page.on('request', (request) => { if (isAction(request.url(), request.method())) sent.push(request.url()); });
  await page.goto(`/r/${id}`);
  await approve(page);
  await page.getByRole('button', { name: /Hoàn tác/ }).hover();
  await page.waitForTimeout(6_500);
  expect(sent).toEqual([]);
  await expect(status(page, 'Chờ bắt đầu')).toBeVisible();
  await page.mouse.move(0, 0);
  await page.locator('body').click({ position: { x: 5, y: 5 } });
  await page.keyboard.press('Control+z');
  await expect(status(page, 'Chờ duyệt')).toBeVisible();
  await page.waitForTimeout(6_000);
  expect(sent).toEqual([]);
});
