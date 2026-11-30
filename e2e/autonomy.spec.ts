import { expect, test } from '@playwright/test';
import { pageAs } from './fixtures';

// Autonomy board (RT-0505): the owner reads six metrics per ISO week under Chỉ số → Tự hành; a partner never sees the tab.

test('the owner sees the autonomy board with its six metric columns', async ({ browser }) => {
  const page = await pageAs(browser, 'owner');
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto('/metrics?tab=autonomy');
  await expect(page.getByRole('tab', { name: 'Tự hành' })).toHaveAttribute('aria-selected', 'true');
  const table = page.getByRole('table');
  await expect(table).toBeVisible();
  for (const header of ['MTTR sự cố', 'Mở lại / gửi trả', 'Thời gian chờ', 'Lead time', 'Chi phí AI', 'AI tự nghiệm thu']) {
    await expect(table.getByRole('columnheader', { name: new RegExp(header) })).toBeVisible();
  }
  await expect(table.getByRole('rowheader')).toHaveCount(8);

  const partner = await pageAs(browser, 'partner');
  await partner.goto('/metrics?tab=autonomy');
  await expect(partner.getByRole('tab', { name: 'Tự hành' })).toHaveCount(0);
});
