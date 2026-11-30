import { expect, test } from '@playwright/test';
import { pageAs, submitAsPartner } from './fixtures';
import { localSql as sql } from './localSql.mjs';

// Lesson book (RT-0507): the owner reads the rework patterns under Chỉ số → Bài học. Data here is synthetic.

test('the owner sees the lesson book with its patterns and the fix filed at three repeats', async ({ browser }) => {
  const first = await submitAsPartner(browser, 'Màn hình đặt món cần lọc theo khu vực');
  const second = await submitAsPartner(browser, 'Báo cáo doanh thu theo ca');
  const at = new Date().toISOString();
  const lesson = (event: number, id: number, pattern: string, title: string, cause: string, rule: string, source: string, target: string) =>
    `INSERT INTO lessons (event_id, request_id, project_id, source, pattern, title, cause, rule, target, model, cost_usd, created_at)
     VALUES (${event}, ${id}, 'pad-order', '${source}', '${pattern}', '${title}', '${cause}', '${rule}', '${target}', 'claude-haiku-5-5', 0.0002, '${at}');`;
  sql([
    lesson(900001, first.id, 'missing-screenshots', 'Bàn giao thiếu ảnh trước/sau', 'Phiên sửa giao diện nhưng không chụp ảnh đối chiếu.', 'Yêu cầu có thay đổi giao diện: chụp ảnh trước khi sửa và sau khi xong, đính kèm khi bàn giao.', 'sendback', 'rule'),
    lesson(900002, second.id, 'deliver-without-verification', 'Bàn giao chưa tự kiểm tra trên bản chạy thật', 'Phần kiểm chứng chỉ nêu kết quả test, không nêu nơi kiểm trên sản phẩm.', 'Mỗi tiêu chí nghiệm thu ghi một dòng: kiểm ở đâu + thấy gì.', 'reopen', 'brief'),
    `INSERT INTO lesson_patterns (project_id, pattern, hits, fix_request_id, first_at, last_at) VALUES
       ('pad-order', 'missing-screenshots', 3, ${first.id}, '${at}', '${at}'),
       ('pad-order', 'deliver-without-verification', 1, NULL, '${at}', '${at}');`,
  ].join('\n'));

  const page = await pageAs(browser, 'owner');
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto('/metrics?tab=lessons');
  await expect(page.getByRole('tab', { name: 'Bài học' })).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByText('Bàn giao thiếu ảnh trước/sau').first()).toBeVisible();
  await expect(page.getByRole('link', { name: 'đã mở yêu cầu sửa' })).toBeVisible();
  await page.screenshot({ path: 'test-results/lessons-after.png', animations: 'disabled', fullPage: true });

  // A partner never sees the tab.
  const partner = await pageAs(browser, 'partner');
  await partner.goto('/metrics?tab=lessons');
  await expect(partner.getByRole('tab', { name: 'Bài học' })).toHaveCount(0);
});
