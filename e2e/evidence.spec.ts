import type { Browser, Page } from '@playwright/test';
import { agentCall, expect, pageAs, test, vi } from './fixtures';

// Delivery with evidence per acceptance criterion (RT-0396): every criterion gets its own evidence box, a review step
// lists what is missing beside each box and at the top, and only then can the delivery be sent.

// Resolved by Playwright against the working directory (the repo root, where the tests run).
const AXE = 'node_modules/axe-core/axe.min.js';

/** WCAG 2.2 A/AA violations (contrast 4.5:1, labels, roles) inside one part of the page, by axe-core. */
async function violations(page: Page, selector: string): Promise<string[]> {
  await page.addScriptTag({ path: AXE });
  return page.evaluate(async (sel) => {
    const axe = (window as unknown as { axe: { run: (c: string, o: object) => Promise<{ violations: Array<{ id: string; nodes: unknown[] }> }> } }).axe;
    const result = await axe.run(sel, { runOnly: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'] });
    return result.violations.map((v) => `${v.id} (${v.nodes.length})`);
  }, selector);
}

const CRITERIA = [
  'Phiếu in bếp có cột Ghi chú cho từng món.',
  'Ghi chú dài hơn 40 ký tự được xuống dòng, không bị cắt.',
  'Máy in cũ ở chi nhánh 1 vẫn in được.',
];

async function startedRequest(browser: Browser, title: string): Promise<number> {
  const partner = await pageAs(browser, 'partner');
  const created = await partner.request.post('/api/requests', {
    data: {
      project_id: 'pad-order', type: 'feature', priority: 'normal', title,
      description: 'Bếp cần thấy ghi chú của từng món trên phiếu in để làm đúng yêu cầu của khách.',
      acceptance_criteria: CRITERIA.join('\n'),
    },
  });
  expect(created.ok(), await created.text()).toBe(true);
  const { id } = await created.json() as { id: number };
  await partner.context().close();
  const owner = await pageAs(browser, 'owner');
  for (const action of ['approve', 'start'] as const) {
    const response = await owner.request.post(`/api/requests/${id}/actions`, { data: { action, note: '' } });
    expect(response.ok(), await response.text()).toBe(true);
  }
  await owner.context().close();
  return id;
}

test('delivery form: one evidence box per criterion, review before sending', async ({ browser }) => {
  const id = await startedRequest(browser, 'Phiếu in bếp hiện ghi chú từng món');
  const page = await pageAs(browser, 'owner');
  await page.setViewportSize({ width: 1280, height: 1100 });
  await page.goto(`/r/${id}`);
  await page.getByRole('complementary').getByRole('button', { name: vi('Bàn giao') }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible();
  await page.screenshot({ path: 'test-results/rt0396-deliver-form.png', animations: 'disabled' });

  const boxes = dialog.getByRole('group', { name: /^Criterion \d/ });
  await expect(boxes).toHaveCount(CRITERIA.length);
  await dialog.getByLabel('Giải pháp đã làm').fill('Thêm cột Ghi chú vào mẫu phiếu in bếp, tự xuống dòng khi dài.');
  await dialog.getByLabel('Kết quả và cách kiểm tra').fill('Đã phát hành bản 3.31; in thử một phiếu có ghi chú dài để xem.');
  await boxes.nth(0).getByLabel('Bằng chứng').fill('Nơi kiểm tra: máy in thử ở bếp chi nhánh 2, phiếu in ra có cột Ghi chú cho cả 3 món.');
  await boxes.nth(2).getByRole('radio', { name: 'Không áp dụng' }).check();

  // Review: the gaps show at the top and next to each box, and nothing is sent yet.
  await dialog.getByRole('button', { name: 'Kiểm tra lại' }).click();
  const summary = dialog.getByRole('alert').filter({ hasText: 'còn thiếu' });
  await expect(summary).toContainText('2 tiêu chí');
  await expect(boxes.nth(1)).toContainText('Cần bằng chứng');
  await expect(boxes.nth(2)).toContainText('Ghi lý do');
  await expect(dialog.getByRole('button', { name: 'Gửi bàn giao' })).toHaveCount(0);
  await expect(summary).toBeInViewport();
  expect(await violations(page, '.dialog')).toEqual([]);
  await page.screenshot({ path: 'test-results/rt0396-deliver-review.png', animations: 'disabled' });

  // The privacy reminder sits next to the upload button.
  await expect(boxes.nth(1)).toContainText('Che thông tin cá nhân');

  // Keyboard: the summary links move focus to the box that needs work.
  await summary.getByRole('link').first().press('Enter');
  await expect(boxes.nth(1).getByLabel('Bằng chứng')).toBeFocused();
  await page.keyboard.type('Nơi kiểm tra: phiếu in thử ở chi nhánh 2, ghi chú 60 ký tự xuống 2 dòng, đọc đủ.');
  await boxes.nth(2).getByLabel('Lý do không áp dụng').fill('Chi nhánh 1 đã thay máy in mới từ tháng 10, không còn máy cũ.');
  await dialog.getByRole('button', { name: 'Kiểm tra lại' }).click();
  const send = dialog.getByRole('button', { name: 'Gửi bàn giao' });
  await expect(send).toBeVisible();
  await page.screenshot({ path: 'test-results/rt0396-deliver-ready.png', animations: 'disabled' });
  await send.click();
  await expect(dialog).toBeHidden();

  // The request shows the evidence criterion by criterion.
  const card = page.getByRole('region', { name: 'Bằng chứng theo tiêu chí' });
  await expect(card).toContainText('Phiếu in bếp có cột Ghi chú cho từng món.');
  await expect(card).toContainText('Không áp dụng');
  expect(await violations(page, '.evidence-card')).toEqual([]);
  await page.screenshot({ path: 'test-results/rt0396-detail-evidence.png', animations: 'disabled', fullPage: true });
});

test('agent delivery: evidence per criterion through MCP is kept and shown', async ({ browser, request }) => {
  const id = await startedRequest(browser, 'Ghi chú món trên phiếu in (bàn giao qua MCP)');
  await agentCall(request, 'deliver', {
    id: String(id), solution: 'Thêm cột Ghi chú vào mẫu phiếu in bếp.', result: 'Đã phát hành bản 3.31 trên máy chủ thử.',
    evidence: [
      { criterion: CRITERIA[0], text: 'Nơi kiểm tra: phiếu in thử ở chi nhánh 2, có cột Ghi chú.' },
      { criterion: CRITERIA[1], links: ['https://example.test/phieu-in-thu'] },
      { criterion: CRITERIA[2], na: true, text: 'Chi nhánh 1 đã thay máy in mới, không còn máy cũ.' },
    ],
  });
  const page = await pageAs(browser, 'partner');
  await page.goto(`/r/${id}`);
  const card = page.getByRole('region', { name: 'Bằng chứng theo tiêu chí' });
  await expect(card).toContainText('https://example.test/phieu-in-thu');
  await expect(card).toContainText('Không áp dụng');
});
