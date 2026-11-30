import { expect, test } from '@playwright/test';
import { ACCOUNTS, BASE_URL } from './accounts.mjs';
import { localSql } from './localSql.mjs';

// Owner alert toasts (RT-0866): read-once, with the runbook line; a high-risk one stays until closed, a done one hides.

const now = new Date().toISOString();
const row = (playbook: string, tier: string, phase: string, title: string, body: string) =>
  `INSERT INTO owner_alerts (request_id, playbook, tier, phase, title, body, runbook, dedupe, created_at, settled_at) VALUES (0, '${playbook}', '${tier}', '${phase}', '${title}', '${body}', 'docs/OWNER_ALERTS.md', 'e2e:${playbook}', '${now}', ${phase === 'done' ? `'${now}'` : "''"});`;

test('the owner sees each alert toast once, with what to do', async ({ browser }) => {
  const shot = process.env.OWNER_ALERTS_SHOT;
  const context = await browser.newContext({ baseURL: BASE_URL, locale: 'vi-VN', viewport: { width: 1280, height: 860 } });
  await context.addCookies([{ name: 'rt_session', value: ACCOUNTS.owner.token, url: BASE_URL }]);
  const page = await context.newPage();
  if (process.env.OWNER_ALERTS_BEFORE) {
    await page.goto('/');
    await page.waitForLoadState('networkidle');
    await page.screenshot({ path: process.env.OWNER_ALERTS_BEFORE, animations: 'disabled' });
  }
  localSql([
    row('hub_watcher', 'high', 'handling', 'Máy làm việc ngừng điểm danh', 'Máy làm việc im lặng. Hub đã chuyển việc sang cloud. Nếu máy không tự lên lại, kiểm tra nguồn và mạng của máy.'),
    row('decision', 'owner', 'action', 'RT-0001 cần anh quyết định', 'Chọn một phương án trên thẻ quyết định (web hoặc Discord). AI làm tiếp theo lựa chọn.'),
    row('done', 'info', 'done', 'Đã xong: Hub vượt ngưỡng lỗi (SLO)', 'RT-0002 đã xử lý xong. Không cần anh làm gì.'),
  ].join('\n'));
  await page.goto('/');
  const stack = page.getByRole('region', { name: 'Cảnh báo cho anh' });
  await expect(stack.getByText('Máy làm việc ngừng điểm danh')).toBeVisible();
  await expect(stack.getByText(/Chọn một phương án/)).toBeVisible();
  await expect(stack.getByText(/Đã xong: Hub vượt/)).toBeVisible();
  if (shot) await page.screenshot({ path: shot, animations: 'disabled' });
  // Read once: a reload shows none of them again.
  await page.reload();
  await page.waitForLoadState('networkidle');
  await expect(page.getByRole('region', { name: 'Cảnh báo cho anh' })).toHaveCount(0);
  await page.goto('/app');
  await expect(page.getByRole('heading', { name: 'Âm báo rủi ro cao' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Tắt âm báo' })).toBeVisible();
  await page.waitForTimeout(800);
  if (process.env.OWNER_ALERTS_DEVICE) await page.screenshot({ path: process.env.OWNER_ALERTS_DEVICE, fullPage: true, animations: 'disabled' });
  await context.close();
});
