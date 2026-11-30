import type { Page } from '@playwright/test';
import { agentCall, expect, pageAs, submitAsPartner, test, vi } from './fixtures';

// The four main journeys of the hub (RT-0318, M3), each through the real Worker, SPA and D1 schema.

/** Runs a request action from the side panel: its button, then the confirm dialog (with an optional note). */
async function act(page: Page, label: string, note?: string): Promise<void> {
  await page.getByRole('complementary').getByRole('button', { name: vi(label) }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible();
  if (note) await dialog.getByRole('textbox').first().fill(note);
  // Approving shows at once and reaches the server after the 5 second "Hoàn tác" window (RT-0366 L2).
  const sent = label === 'Duyệt' ? page.waitForResponse((r) => /\/actions$/.test(r.url()) && r.request().method() === 'POST') : undefined;
  await dialog.getByRole('button', { name: vi(label) }).click();
  await expect(dialog).toBeHidden();
  await sent;
}

/** The step shown in the request header's progress badge (src/progress.ts labels). */
const status = (page: Page, label: string) => page.getByRole('img', { name: new RegExp(`· ${label}:`) });

// New requests are collected by the chat (RT-1690, covered in chat.spec.ts); the wizard only edits one.
test('1. partner files a request and corrects it with the wizard', async ({ browser }) => {
  const { id } = await submitAsPartner(browser, 'Phiếu in bếp thiếu cột');
  const page = await pageAs(browser, 'partner');
  await page.goto(`/r/${id}/edit`);
  await page.getByRole('button', { name: 'Tiếp tục' }).click();
  await page.getByLabel('Tiêu đề').fill('Phiếu in bếp thiếu cột Ghi chú');
  const save = page.getByRole('button', { name: 'Lưu thay đổi' });
  for (let step = 0; step < 4 && !(await save.isVisible()); step += 1) await page.getByRole('button', { name: 'Tiếp tục' }).click();
  await save.click();
  await expect(page).toHaveURL(/\/r\/\d+$/);
  await expect(page.getByRole('heading', { level: 1, name: 'Phiếu in bếp thiếu cột Ghi chú' })).toBeVisible();
  await expect(status(page, 'Chờ duyệt')).toBeVisible();
  await page.goto('/');
  await expect(page.getByRole('link', { name: /Phiếu in bếp thiếu cột Ghi chú/ })).toBeVisible();
});

test('2. owner approves a submitted request', async ({ browser }) => {
  const { id } = await submitAsPartner(browser, 'In phiếu chế biến riêng cho từng món');
  const page = await pageAs(browser, 'owner');
  await page.goto(`/r/${id}`);
  await act(page, 'Duyệt', 'Làm trong đợt này.');
  await expect(status(page, 'Chờ bắt đầu')).toBeVisible();
});

test('3. owner asks for more information and the partner answers', async ({ browser }) => {
  const question = 'Ca được tính theo giờ mở két hay theo lịch nhân viên?';
  const { id } = await submitAsPartner(browser, 'Báo cáo doanh thu theo ca');
  const owner = await pageAs(browser, 'owner');
  await owner.goto(`/r/${id}`);
  await act(owner, 'Yêu cầu bổ sung', question);
  await expect(status(owner, 'Cần bổ sung')).toBeVisible();

  const partner = await pageAs(browser, 'partner');
  await partner.goto(`/r/${id}`);
  await expect(partner.getByText(question).first()).toBeVisible();
  // The answer goes in the timeline composer, which sends the request back to the step that was waiting.
  await partner.getByRole('textbox', { name: 'Nội dung trả lời' }).fill('Theo giờ mở két của từng thu ngân.');
  await partner.getByRole('button', { name: 'Gửi trả lời' }).click();
  await expect(status(partner, 'Chờ duyệt')).toBeVisible();
});

test('4. agent delivers and the partner accepts', async ({ browser, request }) => {
  const { id, code } = await submitAsPartner(browser, 'Thêm cột Ghi chú vào phiếu bếp');
  const owner = await pageAs(browser, 'owner');
  await owner.goto(`/r/${id}`);
  await act(owner, 'Duyệt');
  await expect(status(owner, 'Chờ bắt đầu')).toBeVisible();

  await agentCall(request, 'start_work', { id: code });
  await agentCall(request, 'log_work', { id: code, kind: 'labor', hours: 0.5, description: 'Thêm cột Ghi chú vào mẫu phiếu bếp.' });
  await agentCall(request, 'deliver', {
    id: code, no_tasks_reason: 'Một thay đổi nhỏ trong một mẫu in, không cần chia nhiệm vụ.', solution: 'Thêm cột Ghi chú vào mẫu phiếu bếp.', result: 'Phiếu bếp in cột Ghi chú ở mọi chi nhánh.',
    verification: 'Nơi kiểm tra: máy in bếp thử nghiệm. In phiếu có ghi chú, cột Ghi chú hiện đúng nội dung.',
    partner_check: 'In một phiếu bếp có ghi chú tại chi nhánh 1 và xem cột Ghi chú.',
  });

  const partner = await pageAs(browser, 'partner');
  await partner.goto(`/r/${id}`);
  await expect(status(partner, 'Chờ nghiệm thu')).toBeVisible();
  await act(partner, 'Nghiệm thu');
  await expect(status(partner, 'Hoàn tất')).toBeVisible();
});
