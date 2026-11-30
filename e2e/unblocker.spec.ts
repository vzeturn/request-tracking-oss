import { expect, pageAs, test } from './fixtures';

// "Gỡ chặn" (RT-0561): the owner ticks the flag in the side panel; the request then shows the chip and sorts first.
test('owner ticks "Gỡ chặn" on the request page', async ({ browser }) => {
  const owner = await pageAs(browser, 'owner');
  const created = await owner.request.post('/api/requests', {
    data: {
      project_id: 'pad-order', type: 'feature', priority: 'low', title: 'Cấp quyền đọc kho cho phiên cloud',
      description: 'Phiên cloud cần quyền đọc kho để làm tiếp hai yêu cầu đang bị chặn bởi việc này.',
    },
  });
  expect(created.ok(), await created.text()).toBe(true);
  const { id } = await created.json() as { id: number };
  await owner.setViewportSize({ width: 1280, height: 1000 });
  await owner.goto(`/r/${id}`);
  const side = owner.getByRole('complementary');
  await expect(side).toBeVisible();
  const card = side.getByRole('heading', { name: 'Tiến độ và chi phí' }).locator('xpath=../..');
  await card.screenshot({ path: 'test-results/rt0561-after.png', animations: 'disabled' });
  const flag = side.getByRole('checkbox', { name: /Gỡ chặn/ });
  await flag.click();
  await expect(flag).toBeChecked();
  await expect(owner.locator('.chip', { hasText: 'Gỡ chặn' })).toBeVisible();
  await card.screenshot({ path: 'test-results/rt0561-after-ticked.png', animations: 'disabled' });
});
