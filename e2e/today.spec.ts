import { expect, test } from '@playwright/test';
import { ACCOUNTS, BASE_URL } from './accounts.mjs';
import { localSql } from './localSql.mjs';
import { pageAs, vi } from './fixtures';

// "Hôm nay" box (RT-0518 A2): the owner sees up to five open requests to look at today, each with "Vì sao?", "Sửa"
// (move) and "Bỏ" (dismiss), kept for the day. The local hub has no AI key, so the hub's rule order is used.

const DAY = 86_400_000;
const iso = (ms: number): string => new Date(ms).toISOString();
const quote = (value: string): string => `'${value.replaceAll("'", "''")}'`;

test('the owner gets a "Hôm nay" box with Vì sao? / Sửa / Bỏ that last for the day; a partner does not', async ({ browser }) => {
  const now = Date.now();
  const rows: Array<[string, string, string, string, number]> = [
    ['Sự cố in hoá đơn tại quầy', 'urgent', 'in_progress', 'owner', 1],
    ['Thêm báo cáo doanh thu theo ca', 'high', 'submitted', '', 3],
    ['Đổi màu nút thanh toán', 'normal', 'approved', '', 12],
    ['Kết nối máy in bếp thứ hai', 'high', 'in_progress', 'partner', 6],
    ['Sửa lỗi đồng bộ tồn kho', 'urgent', 'needs_info', '', 2],
    ['Xuất danh sách khách hàng', 'low', 'submitted', '', 20],
    ['Cấp quyền truy cập máy chủ', 'normal', 'in_progress', 'hub', 4],
  ];
  // Another journey (or an earlier run on this database) may already have ranked today: start the day over, so the rows
  // below are candidates and no real refresh is spent.
  localSql("DELETE FROM settings WHERE key IN ('today_box', 'today_box_claim', 'today_box_refresh_claim');");
  localSql(rows.map(([title, priority, status, waiting, age]) =>
    `INSERT INTO requests (project_id, type, title, priority, description, status, waiting_on, requester_email, requester_name, created_at, updated_at)
      VALUES ('pad-order', 'feature', ${quote(title)}, ${quote(priority)}, 'Mẫu cho hộp Hôm nay.', ${quote(status)}, ${quote(waiting)}, ${quote(ACCOUNTS.partner.email)}, 'An', ${quote(iso(now - (age + 1) * DAY))}, ${quote(iso(now - age * DAY))});`).join('\n'));

  const context = await browser.newContext({ baseURL: BASE_URL, locale: 'vi-VN', deviceScaleFactor: 2, viewport: { width: 1280, height: 1000 } });
  await context.addCookies([{ name: 'rt_session', value: ACCOUNTS.owner.token, url: BASE_URL }]);
  const page = await context.newPage();
  await page.goto('/');
  const box = page.getByTestId('today-box');
  await expect(box.getByRole('heading', { name: 'Hôm nay' })).toBeVisible();
  await expect(box.getByText('Thứ tự theo quy tắc của hub')).toBeVisible();
  const items = box.getByTestId('today-item');
  await expect(items).toHaveCount(5);
  await expect(items.first()).toContainText('Sự cố in hoá đơn tại quầy');
  const codes = async () => (await items.locator('.code').allTextContents()).map((t) => t.trim());
  const before = await codes();

  // Vì sao? shows the reason and the facts the hub used.
  await items.first().getByRole('button', { name: `Vì sao? (${before[0]})` }).click();
  await expect(items.first().getByTestId('today-why')).toContainText('Đang chờ bạn quyết định');
  await expect(items.first().getByTestId('today-why')).toContainText('Ưu tiên khẩn cấp');

  // Sửa: move the second one up.
  const editButton = items.nth(1).getByRole('button', { name: `Sửa (${before[1]})` });
  await editButton.click();
  await expect(editButton).toHaveAttribute('aria-expanded', 'true');
  await items.nth(1).getByRole('button', { name: `Đưa ${before[1]} lên` }).click();
  await expect.poll(codes).toEqual([before[1], before[0], ...before.slice(2)]);

  // Bỏ: drop the (now) first one; another request fills its place.
  await items.first().getByRole('button', { name: `Bỏ (${before[1]})` }).click();
  await expect.poll(codes).not.toContain(before[1]);
  // Focus moves to the row that took its place instead of falling to the page.
  await expect(items.first().getByRole('button', { name: `Vì sao? (${before[0]})` })).toBeFocused();
  await expect(items).toHaveCount(5);
  const after = await codes();
  expect(after.slice(0, 4)).toEqual([before[0], ...before.slice(2)]);

  // Kept for the day: a reload shows the same box.
  await page.reload();
  await expect(items).toHaveCount(5);
  expect(await codes()).toEqual(after);

  // Làm mới ranks again (moves reset, the dismissal stays).
  await box.getByRole('button', { name: 'Làm mới' }).click();
  await expect(box.getByRole('button', { name: 'Làm mới' })).toHaveAttribute('data-tip', /còn 2 lần/);
  expect(await codes()).not.toContain(before[1]);
  await context.close();

  // A partner sees no box and the API refuses them.
  const partner = await pageAs(browser, 'partner');
  await partner.goto('/');
  await expect(partner.getByRole('heading', { name: vi('Yêu cầu') })).toBeVisible();
  await expect(partner.getByTestId('today-box')).toHaveCount(0);
  expect((await partner.request.get('/api/today')).status()).toBe(403);
  await partner.context().close();
});
