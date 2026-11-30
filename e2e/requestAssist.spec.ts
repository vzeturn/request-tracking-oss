import { expect, test } from '@playwright/test';
import { ACCOUNTS, BASE_URL } from './accounts.mjs';
import { pageAs, submitAsPartner, vi } from './fixtures';

// "Trợ lý AI" card on a request (RT-0518 A3): owner only. The local hub has no AI key, so the real call answers with the
// fallback; the answers below are faked at the network edge to cover the result states (Vì sao? / Sửa / Bỏ / into the
// comment box without posting).

test('the owner sees the Trợ lý AI card with fallback, summary, question and draft states; a partner does not', async ({ browser }) => {
  const made = await submitAsPartner(browser, 'Thêm nút in lại hoá đơn');
  const context = await browser.newContext({ baseURL: BASE_URL, locale: 'vi-VN', viewport: { width: 1280, height: 1100 } });
  await context.addCookies([{ name: 'rt_session', value: ACCOUNTS.owner.token, url: BASE_URL }]);
  const page = await context.newPage();
  await page.goto(`/r/${made.id}`);
  const card = page.getByTestId('assist-card');
  await expect(card.getByRole('heading', { name: 'Trợ lý AI' })).toBeVisible();
  for (const name of ['Tóm tắt', 'Hỏi', 'Soạn trả lời']) await expect(card.getByRole('button', { name: vi(name) })).toBeVisible();

  // Real call, no key on the local hub: a clear message, nothing else.
  await card.getByRole('button', { name: vi('Tóm tắt') }).click();
  await expect(card.getByTestId('assist-fallback')).toContainText('hub chưa có khóa AI');
  await card.getByRole('button', { name: 'Đóng' }).click();
  await expect(card.getByTestId('assist-fallback')).toHaveCount(0);

  // Faked answers.
  let posted = 0;
  await page.route(`**/api/requests/${made.id}/assist`, async (route) => {
    const body = route.request().postDataJSON() as { kind: string; question?: string };
    const text = body.kind === 'draft' ? 'Chào An, chúng tôi đã nhận yêu cầu và sẽ báo lại sau khi duyệt.'
      : body.kind === 'ask' ? `Trả lời cho: ${body.question}` : 'Yêu cầu thêm nút in lại hoá đơn, đang chờ duyệt.';
    await new Promise((resolve) => setTimeout(resolve, 200));
    await route.fulfill({ json: { ok: true, kind: body.kind, text, why: 'Dựa vào trạng thái và mô tả.', used: ['Trạng thái', 'Mô tả'], model: 'fake' } });
  });
  page.on('request', (r) => { if (r.method() === 'POST' && r.url().includes('/comments')) posted += 1; });

  await card.getByRole('button', { name: vi('Tóm tắt') }).click();
  await expect(card.getByTestId('assist-loading')).toBeVisible();
  const outputs = card.getByTestId('assist-output');
  await expect(outputs).toHaveCount(1);
  await expect(outputs.first().getByTestId('assist-text')).toContainText('đang chờ duyệt');

  // Vì sao?
  await outputs.first().getByRole('button', { name: 'Vì sao?' }).click();
  await expect(outputs.first().getByTestId('assist-why')).toContainText('Dữ kiện đã dùng: Trạng thái · Mô tả');

  // Hỏi
  await card.getByRole('button', { name: vi('Hỏi') }).click();
  await card.getByLabel('Câu hỏi về yêu cầu này').fill('Đang chờ ai?');
  await card.getByRole('button', { name: 'Hỏi trợ lý' }).click();
  await expect(outputs).toHaveCount(2);
  await expect(outputs.first()).toContainText('Trả lời cho: Đang chờ ai?');

  // Soạn trả lời -> Sửa -> into the comment box; nothing is posted.
  await card.getByRole('button', { name: 'Soạn trả lời' }).click();
  await expect(outputs).toHaveCount(3);
  const draft = outputs.first();
  await draft.getByRole('button', { name: vi('Sửa') }).click();
  await draft.getByRole('textbox', { name: /Sửa/ }).fill('Chào An, đã nhận yêu cầu.');
  await draft.getByRole('button', { name: 'Đưa vào ô bình luận' }).click();
  await expect(page.locator('.tl-card .composer textarea')).toHaveValue('Chào An, đã nhận yêu cầu.');
  expect(posted).toBe(0);

  // Bỏ
  await draft.getByRole('button', { name: 'Bỏ' }).click();
  await expect(outputs).toHaveCount(2);
  await context.close();

  // A partner has no card, and the API refuses them.
  const partner = await pageAs(browser, 'partner');
  await partner.goto(`/r/${made.id}`);
  await expect(partner.getByText(made.code).first()).toBeVisible();
  await expect(partner.getByTestId('assist-card')).toHaveCount(0);
  expect((await partner.request.post(`/api/requests/${made.id}/assist`, { data: { kind: 'summary' } })).status()).toBe(403);
  await partner.context().close();
});
