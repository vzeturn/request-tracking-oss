import { expect, pageAs, seedRequests, submitAsPartner, test, vi } from './fixtures';

// The request list at scale (RT-0366 L3): over 200 requests come in pages of 50 by cursor, are grouped by status,
// and a filter set can be saved and reopened after a reload.

test('a long list pages by cursor, groups by status and reopens a saved view', async ({ browser }) => {
  test.setTimeout(180_000);
  await seedRequests(browser, 210, 'Danh sách dài');
  const page = await pageAs(browser, 'owner');
  const rows = page.locator('a.rq');
  await page.goto('/');

  // The first page holds 50 rows, all in the one group the new requests share.
  await expect(rows).toHaveCount(50);
  await expect(page.locator('.rq-group-head')).toHaveCount(1);
  await expect(page.locator('.rq-group-head')).toContainText('Chờ duyệt');
  await expect(page.locator('.toolbar-count')).toContainText('+');
  await page.screenshot({ path: 'test-results/l3-1-first-page-grouped.png', animations: 'disabled' });

  // "Tải thêm" brings the next 50, none twice.
  await page.getByRole('button', { name: 'Tải thêm' }).click();
  await expect(rows).toHaveCount(100);
  const hrefs = await rows.evaluateAll((links) => links.map((a) => a.getAttribute('href')));
  expect(new Set(hrefs).size).toBe(100);
  await page.screenshot({ path: 'test-results/l3-2-load-more-100.png', animations: 'disabled', fullPage: true });

  // A group folds away.
  // (collapsing leaves the end of the list in view, so the automatic loading may bring more rows meanwhile)
  await page.locator('.rq-group-head').click();
  await expect(rows).toHaveCount(0);
  await page.locator('.rq-group-head').click();
  await expect.poll(() => rows.count()).toBeGreaterThanOrEqual(100);

  // Save the filters (search text, grouping off), reload, and open the view again.
  await page.getByRole('searchbox', { name: 'Tìm yêu cầu' }).fill('dài 12');
  await page.getByRole('checkbox', { name: 'Nhóm theo trạng thái' }).uncheck();
  await expect(page.locator('.rq-group-head')).toHaveCount(0);
  await expect.poll(() => rows.count()).toBe(11);
  await page.getByRole('button', { name: 'Lưu chế độ xem' }).click();
  await page.getByRole('textbox', { name: 'Tên chế độ xem' }).fill('Nhóm 12');
  await page.getByRole('button', { name: vi('Lưu') }).click();
  await expect(page.getByRole('combobox', { name: 'Chế độ xem đã lưu' }).locator('option', { hasText: 'Nhóm 12' })).toHaveCount(1);
  await page.screenshot({ path: 'test-results/l3-3-view-saved.png', animations: 'disabled' });

  await page.reload();
  await expect(rows).toHaveCount(50);
  await page.getByRole('combobox', { name: 'Chế độ xem đã lưu' }).selectOption({ label: 'Nhóm 12' });
  await expect(page.getByRole('searchbox', { name: 'Tìm yêu cầu' })).toHaveValue('dài 12');
  await expect(page.getByRole('checkbox', { name: 'Nhóm theo trạng thái' })).not.toBeChecked();
  await expect.poll(() => rows.count()).toBe(11);
  await page.screenshot({ path: 'test-results/l3-4-view-reopened-after-reload.png', animations: 'disabled' });
  await page.context().close();
});

test('requests in different statuses fall into separate groups, each headed by its status', async ({ browser }) => {
  const prefix = `Nhóm trạng thái ${Date.now()}`;
  await submitAsPartner(browser, `${prefix} chờ`);
  const approved = await submitAsPartner(browser, `${prefix} duyệt`);
  const info = await submitAsPartner(browser, `${prefix} bổ sung`);
  const owner = await pageAs(browser, 'owner');
  const act = async (id: number, action: string, note = '') => {
    const response = await owner.request.post(`/api/requests/${id}/actions`, { data: { action, note } });
    expect(response.ok(), await response.text()).toBe(true);
  };
  await act(approved.id, 'approve');
  await act(info.id, 'request_info', 'Cần ảnh phiếu in mẫu.');
  await owner.goto('/');
  await owner.getByRole('searchbox', { name: 'Tìm yêu cầu' }).fill(prefix);
  const heads = owner.locator('.rq-group-head');
  await expect(heads).toHaveCount(3);
  for (const label of ['Chờ duyệt', 'Đã duyệt, chờ xử lý', 'Cần bổ sung thông tin']) await expect(heads.filter({ hasText: label })).toHaveCount(1);
  // Each row sits under its own status: three groups, one row each.
  await expect(owner.locator('a.rq')).toHaveCount(3);
  await owner.screenshot({ path: 'test-results/l3-5-groups-by-status.png', animations: 'disabled' });
  await owner.context().close();
});
