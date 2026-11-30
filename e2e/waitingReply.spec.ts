import { agentCall, expect, pageAs, submitAsPartner, test } from './fixtures';

// RT-0873: a request parked on the requester carries its own reply box; the owner (or the requester) answers there and
// the request goes back to work at once instead of staying parked.

test('the owner answers a requester wait inside the banner and the work resumes', async ({ browser, request }) => {
  const { id, code } = await submitAsPartner(browser, 'Cảnh báo chi nhánh chốt dữ liệu chậm');
  const owner = await pageAs(browser, 'owner');
  const approved = await owner.request.post(`/api/requests/${id}/actions`, { data: { action: 'approve' } });
  expect(approved.ok(), await approved.text()).toBe(true);
  await agentCall(request, 'start_work', { id: code });
  await agentCall(request, 'set_waiting', { id: code, waiting_on: 'partner', note: 'Máy POS của chi nhánh mất kết nối từ 20/11: cần bật lại máy và kiểm tra mạng.' });

  await owner.setViewportSize({ width: 1280, height: 900 });
  await owner.goto(`/r/${id}`);
  const banner = owner.locator('.banner').filter({ hasText: 'Tạm dừng' });
  await expect(banner).toBeVisible();
  if (process.env.WAIT_REPLY_BEFORE) await banner.screenshot({ path: process.env.WAIT_REPLY_BEFORE, animations: 'disabled' });

  const box = banner.getByRole('textbox', { name: 'Trả lời phần đang chờ' });
  await box.fill('Chi nhánh đã ngừng hoạt động, tắt cảnh báo cho chi nhánh này.');
  if (process.env.WAIT_REPLY_AFTER) await banner.screenshot({ path: process.env.WAIT_REPLY_AFTER, animations: 'disabled' });
  await banner.getByRole('button', { name: 'Gửi và làm tiếp' }).click();

  await expect(owner.locator('.banner').filter({ hasText: 'AI đã đặt lịch làm tiếp' })).toBeVisible();
  await expect(owner.getByText('Chủ dự án đã trả lời: Chi nhánh đã ngừng hoạt động').first()).toBeVisible();
  if (process.env.WAIT_REPLY_SENT) await owner.locator('.banner').first().screenshot({ path: process.env.WAIT_REPLY_SENT, animations: 'disabled' });
});
