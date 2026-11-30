import { expect, pageAs, submitAsPartner, test, vi } from './fixtures';

// Chat intake (RT-0369): describe in words, answer the question, confirm the draft, and the request waits for the owner.
// On this stack the assistant is the scripted one (ENVIRONMENT = 'e2e'), so the journey needs no API key.

test('partner describes a request in the chat, confirms the draft and it is filed as submitted', async ({ browser }) => {
  const page = await pageAs(browser, 'partner');
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/chat');
  await expect(page.getByRole('heading', { level: 1, name: 'Tạo yêu cầu bằng chat' })).toBeVisible();

  const box = page.getByRole('textbox', { name: 'Điều bạn cần' });
  await box.fill('Máy in ở quầy spa không ra bill');
  await page.getByRole('button', { name: vi('Gửi') }).click();
  await expect(page.getByText('Việc này cần xong trước ngày nào và ảnh hưởng những ai?')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Xác nhận tạo yêu cầu' })).toHaveCount(0);
  await page.screenshot({ path: 'test-results/chat-1-question.png', animations: 'disabled' });

  await box.fill('Gấp, cả ba quầy thu ngân đều bị từ sáng nay');
  await page.getByRole('button', { name: vi('Gửi') }).click();
  const card = page.getByRole('region', { name: 'Bản nháp yêu cầu' });
  await expect(card).toBeVisible();
  await expect(card.getByText('Máy in ở quầy spa không ra bill', { exact: true })).toBeVisible();
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(overflow).toBeLessThanOrEqual(0);
  await page.screenshot({ path: 'test-results/chat-2-draft.png', animations: 'disabled', fullPage: true });

  await card.getByRole('button', { name: 'Xác nhận tạo yêu cầu' }).click();
  await expect(page).toHaveURL(/\/r\/\d+$/);
  await expect(page.getByRole('heading', { level: 1, name: 'Máy in ở quầy spa không ra bill' })).toBeVisible();
  await expect(page.getByRole('img', { name: /· Chờ duyệt:/ })).toBeVisible();
  await page.screenshot({ path: 'test-results/chat-3-submitted.png', animations: 'disabled' });

  const id = Number(new URL(page.url()).pathname.split('/').pop());
  const detail = await (await page.request.get(`/api/requests/${id}`)).json() as { status: string; events: { kind: string; detail: string }[] };
  expect(detail.status).toBe('submitted');
  const mark = detail.events.find((e) => e.kind === 'created_via_chat');
  expect(mark?.detail).toMatch(/\/chat\/\d+/);
  // The source mark shows in the request's timeline.
  await page.getByRole('tab', { name: /Diễn biến/ }).click();
  const markText = page.getByText(/Tạo qua chat AI/).first();
  await markText.scrollIntoViewIfNeeded();
  await expect(markText).toBeVisible();
  await page.screenshot({ path: 'test-results/chat-4-source-mark.png', animations: 'disabled' });
  // The stored conversation opens for the requester.
  await page.goto(mark!.detail.match(/\/chat\/\d+/)![0]);
  await expect(page.getByText('Gấp, cả ba quầy thu ngân đều bị từ sáng nay')).toBeVisible();
  await page.screenshot({ path: 'test-results/chat-5-transcript.png', animations: 'disabled', fullPage: true });
  await page.context().close();
});

test('the floating assistant launcher opens the chat for a partner and is absent where it would be in the way', async ({ browser }) => {
  const page = await pageAs(browser, 'partner');
  const launcher = page.getByRole('link', { name: 'Mở trợ lý tạo yêu cầu bằng chat' });
  for (const size of [{ width: 1280, height: 800 }, { width: 390, height: 844 }]) {
    await page.setViewportSize(size);
    await page.goto('/');
    await expect(launcher).toBeVisible();
    const box = await launcher.boundingBox();
    expect(box?.width).toBeDefined();
    expect(box?.width).toBeGreaterThanOrEqual(48);
    expect(box?.height).toBeGreaterThanOrEqual(48);
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    expect(overflow).toBeLessThanOrEqual(0);
    if (size.width === 390) {
      const tab = await page.locator('.tabbar').boundingBox();
      expect((box?.y ?? 0) + (box?.height ?? 0)).toBeLessThanOrEqual(tab?.y ?? 0);
    }
  }
  await launcher.click();
  await expect(page).toHaveURL(/\/chat$/);
  await expect(page.getByRole('heading', { level: 1, name: 'Tạo yêu cầu bằng chat' })).toBeVisible();
  await expect(launcher).toHaveCount(0);
  for (const path of ['/new', '/voice']) {
    await page.goto(path);
    await expect(launcher).toHaveCount(0);
  }
  // The request detail page docks its own action bar on a phone; the launcher must not cover it.
  const { id } = await submitAsPartner(browser, 'Kiểm tra nút trợ lý trên trang chi tiết');
  await page.goto(`/r/${id}`);
  await expect(page.getByRole('heading', { level: 1, name: 'Kiểm tra nút trợ lý trên trang chi tiết' })).toBeVisible();
  await expect(launcher).toBeHidden();
  await page.goto(`/r/${id}/edit`);
  await expect(launcher).toHaveCount(0);
  await page.context().close();
});

// The e2e project has no node typings; Playwright runs on node, so Buffer is there.
const nodeBuffer = (globalThis as unknown as { Buffer: { from: (text: string) => never } }).Buffer;

// RT-0472: files go into the chat quietly — paste a screenshot, pick one with the paperclip — and land on the new request.
test('files pasted and picked in the chat are attached to the request it creates', async ({ browser }) => {
  const page = await pageAs(browser, 'partner');
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/chat');
  const box = page.getByRole('textbox', { name: 'Điều bạn cần' });
  // A 1x1 PNG pasted as a clipboard screenshot.
  await box.focus();
  await page.evaluate(() => {
    const bytes = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII='), (c) => c.charCodeAt(0));
    const data = new DataTransfer();
    data.items.add(new File([bytes], 'image.png', { type: 'image/png' }));
    document.activeElement!.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
  });
  const chips = page.getByRole('list', { name: 'Tệp sẽ đính kèm' });
  await expect(chips.getByRole('listitem')).toHaveCount(1);
  await expect(chips).toContainText(/anh-chup-.*\.png/);
  const chooser = page.waitForEvent('filechooser');
  await page.getByRole('button', { name: 'Đính kèm ảnh hoặc tệp' }).click();
  await (await chooser).setFiles({ name: 'bien-ban.pdf', mimeType: 'application/pdf', buffer: nodeBuffer.from('%PDF-1.4\n%%EOF\n') });
  await expect(chips.getByRole('listitem')).toHaveCount(2);
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(overflow).toBeLessThanOrEqual(0);
  // The chips scroll inside the input row; they never push the send button off a phone screen.
  const send = await page.getByRole('button', { name: vi('Gửi') }).boundingBox();
  expect((send?.x ?? 0) + (send?.width ?? 0)).toBeLessThanOrEqual(390);
  await page.screenshot({ path: 'test-results/chat-files-1-staged.png', animations: 'disabled' });

  await box.fill('Máy in ở quầy spa không ra bill');
  await page.getByRole('button', { name: vi('Gửi') }).click();
  await expect(page.getByText(/📎 anh-chup-.*bien-ban\.pdf/)).toBeVisible();
  await expect(page.getByText('Việc này cần xong trước ngày nào và ảnh hưởng những ai?')).toBeVisible();
  await box.fill('Gấp, cả ba quầy thu ngân đều bị từ sáng nay');
  await page.getByRole('button', { name: vi('Gửi') }).click();
  const card = page.getByRole('region', { name: 'Bản nháp yêu cầu' });
  await expect(card.getByText('2 tệp, gắn vào yêu cầu ngay khi tạo')).toBeVisible();
  await page.screenshot({ path: 'test-results/chat-files-2-draft.png', animations: 'disabled', fullPage: true });

  await card.getByRole('button', { name: 'Xác nhận tạo yêu cầu' }).click();
  await expect(page).toHaveURL(/\/r\/\d+$/);
  const id = Number(new URL(page.url()).pathname.split('/').pop());
  const detail = await (await page.request.get(`/api/requests/${id}`)).json() as { attachments: { filename: string }[] };
  expect(detail.attachments.map((a) => a.filename).sort()).toEqual([expect.stringMatching(/^anh-chup-.*\.png$/), 'bien-ban.pdf']);
  await page.context().close();
});
