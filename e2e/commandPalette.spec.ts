import { expect, test } from '@playwright/test';
import { ACCOUNTS, BASE_URL } from './accounts.mjs';
import { localSql } from './localSql.mjs';
import { pageAs, vi } from './fixtures';

// Command palette and search by words (RT-0518 A4). The local hub has no AI key, so the parse answer is faked in the
// browser; the palette itself and the plain search run for real.

const quote = (value: string): string => `'${value.replaceAll("'", "''")}'`;

async function ownerPage(browser: import('@playwright/test').Browser) {
  const context = await browser.newContext({ baseURL: BASE_URL, locale: 'vi-VN', viewport: { width: 1280, height: 900 } });
  await context.addCookies([{ name: 'rt_session', value: ACCOUNTS.owner.token, url: BASE_URL }]);
  return { context, page: await context.newPage() };
}

test('Ctrl+K opens the palette, Enter on a code opens the request, Esc closes it', async ({ browser }) => {
  localSql(`INSERT INTO requests (project_id, type, title, priority, description, status, requester_email, requester_name, created_at, updated_at)
    VALUES ('pad-order', 'feature', ${quote('Mẫu cho bảng lệnh Ctrl+K')}, 'normal', 'Mẫu cho bảng lệnh.', 'submitted', ${quote(ACCOUNTS.partner.email)}, 'An', '2026-11-01T00:00:00.000Z', '2026-11-01T00:00:00.000Z');`);
  const { context, page } = await ownerPage(browser);
  await page.goto('/');
  await expect(page.getByRole('heading', { name: vi('Yêu cầu') })).toBeVisible();
  const palette = page.getByTestId('palette');
  await expect(palette).toHaveCount(0);
  await page.keyboard.press('Control+k');
  await expect(palette).toBeVisible();
  const input = palette.getByRole('combobox');
  await expect(input).toBeFocused();
  await expect(palette.getByRole('listbox')).toBeVisible();

  // Esc closes and focus goes back to the page.
  await page.keyboard.press('Escape');
  await expect(palette).toHaveCount(0);

  // The visible button opens it too; Tab never leaves the palette.
  await page.getByTestId('palette-open').click();
  await expect(palette).toBeVisible();
  await page.keyboard.press('Tab');
  await expect(input).toBeFocused();

  // A page by name: arrows pick, Enter goes.
  await input.fill('chi phi');
  const options = palette.getByRole('option');
  await expect(options.first()).toHaveAttribute('aria-selected', 'true');
  await input.fill('');
  await page.keyboard.press('ArrowDown');
  await expect(options.nth(1)).toHaveAttribute('aria-selected', 'true');
  await page.keyboard.press('ArrowUp');
  await expect(options.first()).toHaveAttribute('aria-selected', 'true');

  // A code: Enter opens that request.
  const all = (await (await page.request.get('/api/requests')).json()) as Array<{ id: number; title: string }>;
  const id = all.find((r) => r.title === 'Mẫu cho bảng lệnh Ctrl+K')!.id;
  await input.fill(`RT-${String(id).padStart(4, '0')}`);
  await expect(options.first()).toContainText('Mở RT-');
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(new RegExp(`/r/${id}$`));
  await expect(palette).toHaveCount(0);
  await context.close();
});

test('"Tìm: …" opens the list with the sentence; the AI reading shows chips with Vì sao? / Sửa / Bỏ', async ({ browser }) => {
  const { context, page } = await ownerPage(browser);
  await page.route('**/api/search/parse', (route) => route.fulfill({
    json: {
      ok: true, note: '', why: 'Gấp = khẩn cấp; PadOrder là dự án pad-order.',
      filter: { project: 'pad-order', priority: 'urgent' }, terms: ['invoice'],
    },
  }));
  await page.goto('/');
  await expect(page.getByRole('heading', { name: vi('Yêu cầu') })).toBeVisible();
  await page.keyboard.press('Control+k');
  await page.getByTestId('palette').getByRole('combobox').fill('yêu cầu gấp của PadOrder');
  await page.getByTestId('palette').getByRole('option', { name: /Tìm: yêu cầu gấp của PadOrder/ }).click();
  await expect(page).toHaveURL(/\/$/);
  const chips = page.getByTestId('search-chips');
  await expect(chips).toBeVisible();
  await expect(chips).toContainText('Dự án: Acme PDA Order');
  await expect(chips).toContainText('Mức: Khẩn cấp');
  await expect(chips).toContainText('≈ invoice');

  await chips.getByRole('button', { name: 'Vì sao?' }).click();
  await expect(page.getByTestId('search-why')).toContainText('Gấp = khẩn cấp');

  // One chip off: the others stay.
  await chips.getByRole('button', { name: /^Remove.*Priority:/ }).click();
  await expect(chips).not.toContainText('Mức:');
  await expect(chips).toContainText('Dự án: Acme PDA Order');

  // Sửa: the project moves into the normal filter, the synonym stays as a chip.
  await chips.getByRole('button', { name: vi('Sửa') }).click();
  await expect(page.locator('select[aria-label*="Dự án"]')).toHaveValue('pad-order');
  await expect(chips).not.toContainText('Dự án:');
  await expect(chips).toContainText('≈ invoice');

  // A second "Tìm: …" from the list itself applies again (the page does not remount).
  await page.keyboard.press('Control+k');
  await page.getByTestId('palette').getByRole('combobox').fill('lỗi checkin tuần này');
  await page.getByTestId('palette').getByRole('option', { name: /Tìm: lỗi checkin tuần này/ }).click();
  await expect(page.getByTestId('list-search')).toHaveValue('lỗi checkin tuần này');
  await expect(page).not.toHaveURL(/ask=/);
  await expect(page.getByTestId('search-chips')).toContainText('≈ invoice');
  await page.keyboard.press('Control+k');
  await page.getByTestId('palette').getByRole('combobox').fill('yêu cầu gấp của PadOrder');
  await page.getByTestId('palette').getByRole('option', { name: /Tìm: yêu cầu gấp của PadOrder/ }).click();
  await expect(page.getByTestId('list-search')).toHaveValue('yêu cầu gấp của PadOrder');
  await expect(page.getByTestId('search-chips')).toContainText('Dự án: Acme PDA Order');

  // Bỏ: back to plain title search with the typed sentence.
  await chips.getByRole('button', { name: vi('Bỏ') }).click();
  await expect(chips).toHaveCount(0);
  await expect(page.getByTestId('list-search')).toHaveValue('yêu cầu gấp của PadOrder');
  await context.close();
});

test('without the AI the sentence is a plain search with a note, and a partner has no AI button', async ({ browser }) => {
  const { context, page } = await ownerPage(browser);
  await page.goto('/');
  const search = page.getByTestId('list-search');
  await search.fill('bảng lệnh Ctrl+K');
  await page.getByRole('button', { name: 'Lọc bằng lời' }).click();
  await expect(page.getByTestId('search-note')).toContainText('khóa AI');
  await expect(page.getByTestId('search-chips')).toHaveCount(0);
  await expect(page.getByText('Mẫu cho bảng lệnh Ctrl+K').first()).toBeVisible();
  await context.close();

  const partner = await pageAs(browser, 'partner');
  await partner.goto('/');
  await expect(partner.getByTestId('list-search')).toBeVisible();
  await expect(partner.getByRole('button', { name: 'Lọc bằng lời' })).toHaveCount(0);
  await partner.keyboard.press('Control+k');
  await expect(partner.getByTestId('palette')).toBeVisible();
  await partner.context().close();
});
