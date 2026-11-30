import { expect, test } from '@playwright/test';
import { agentCall, pageAs } from './fixtures';
import { localSql } from './localSql.mjs';

// Goal mode (RT-0520): the owner sets a goal over MCP or the form, sees it under Chỉ số → Mục tiêu with its progress
// line; a partner never sees the tab.

test('the owner sees a goal with its progress line under Chỉ số → Mục tiêu', async ({ browser, request }) => {
  const goal = await agentCall(request, 'create_goal', {
    project_id: 'request-tracking', title: 'Giảm báo lỗi đang mở về 2', metric: 'open_bugs',
    direction: 'down', target: 2, deadline: '2099-12-31', budget_usd: 1, approval: 'owner',
  }) as { id: number };
  // A week of daily samples (the daily job writes one per Vietnam day; no API writes past days).
  const days = [9, 8, 7, 6, 5, 4, 3].map((value, i) => `(${goal.id}, '2026-11-${String(10 + i).padStart(2, '0')}', ${value})`);
  localSql(`INSERT OR REPLACE INTO goal_samples (goal_id, day, value) VALUES ${days.join(', ')};
    UPDATE goals SET baseline = 9, last_value = 3 WHERE id = ${goal.id};`);
  const page = await pageAs(browser, 'owner');
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto('/metrics?tab=goals');
  await expect(page.getByRole('tab', { name: 'Mục tiêu' })).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByText('Giảm báo lỗi đang mở về 2').first()).toBeVisible();
  await expect(page.getByRole('img', { name: /mẫu đo hằng ngày so với mục tiêu/ }).first()).toBeVisible();
  if (process.env.GOALS_SHOT) await page.screenshot({ path: process.env.GOALS_SHOT, fullPage: true });

  const partner = await pageAs(browser, 'partner');
  await partner.goto('/metrics?tab=goals');
  await expect(partner.getByRole('tab', { name: 'Mục tiêu' })).toHaveCount(0);
});
