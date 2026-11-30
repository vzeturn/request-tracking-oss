import type { Page } from '@playwright/test';
import { expect, pageAs, submitAsPartner, test } from './fixtures';

// Phone layout (RT-0366 L4): at 390x844 nothing is cut, the filters are a bottom sheet, the status tiles show whole.

test.use({ viewport: { width: 390, height: 844 } });

/** Elements of the page that overflow the viewport sideways or hide text behind an ellipsis / clip. */
async function cutThings(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const width = document.documentElement.clientWidth;
    const problems: string[] = [];
    if (document.documentElement.scrollWidth > width) problems.push('document scrolls sideways');
    const main = document.querySelector('main, .main') as HTMLElement | null;
    if (main && main.scrollWidth > main.clientWidth) problems.push(`main scrolls sideways (${main.scrollWidth} > ${main.clientWidth})`);
    // A box that scrolls on purpose (code blocks) may hold content past the edge.
    const scrolls = (el: Element) => { const o = getComputedStyle(el).overflowX; return o === 'auto' || o === 'scroll'; };
    for (const el of Array.from(document.querySelectorAll('main *, .main *')) as HTMLElement[]) {
      const rect = el.getBoundingClientRect();
      if (rect.width <= 1 || rect.height <= 1 || getComputedStyle(el).visibility === 'hidden') continue;
      const label = `${el.tagName.toLowerCase()}.${el.className && typeof el.className === 'string' ? el.className.split(' ')[0] : ''} "${(el.textContent ?? '').trim().slice(0, 30)}"`;
      let inStrip = false;
      for (let up: Element | null = el.parentElement; up && up !== document.body; up = up.parentElement) if (scrolls(up)) { inStrip = true; break; }
      if (!inStrip && (rect.right > width + 0.5 || rect.left < -0.5) && !el.closest('svg')) problems.push(`outside viewport: ${label}`);
      const style = getComputedStyle(el);
      const clips = style.textOverflow === 'ellipsis' || style.overflowX === 'hidden';
      if (clips && el.scrollWidth > el.clientWidth + 1 && (el.textContent ?? '').trim()) problems.push(`text clipped: ${label}`);
    }
    return problems;
  });
}

test('the filters of the request list are a bottom sheet and the tiles and chips are whole', async ({ browser }) => {
  await submitAsPartner(browser, 'Một tiêu đề thật dài để kiểm tra rằng tên yêu cầu không bị cắt trên màn hình điện thoại 390px');
  const page = await pageAs(browser, 'owner');
  await page.goto('/');
  await expect(page.locator('a.rq').first()).toBeVisible();

  // Tiles: every number and label is fully visible (tabular figures), nothing ellipsised.
  const tiles = page.locator('.kpis > .kpi');
  expect(await tiles.count()).toBeGreaterThan(5);
  const tileProblems = await tiles.evaluateAll((els) => els.flatMap((tile) => {
    const out: string[] = [];
    for (const part of Array.from(tile.querySelectorAll<HTMLElement>('.n, .t, .t-short, .t-full'))) {
      if (part.getBoundingClientRect().width === 0) continue;
      const style = getComputedStyle(part);
      if (part.scrollWidth > part.clientWidth + 1) out.push(`${part.className}: ${part.textContent}`);
      if (style.textOverflow === 'ellipsis' && part.scrollWidth > part.clientWidth) out.push(`ellipsis ${part.textContent}`);
      if (part.classList.contains('n') && !style.fontVariantNumeric.includes('tabular-nums')) out.push('numbers are not tabular');
    }
    return out;
  }));
  expect(tileProblems).toEqual([]);
  // No swipe strip: every tile lies whole inside the 390px screen and the tile box does not scroll.
  const boxes = await tiles.evaluateAll((els) => els.map((el) => { const r = el.getBoundingClientRect(); return { left: r.left, right: r.right }; }));
  for (const box of boxes) { expect(box.left).toBeGreaterThanOrEqual(0); expect(box.right).toBeLessThanOrEqual(390); }
  expect(await page.locator('.kpis').evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
  expect(await cutThings(page)).toEqual([]);

  // The search box's placeholder fits whole (a clipped placeholder reads as a cut word).
  const search = page.getByRole('searchbox', { name: 'Tìm yêu cầu' });
  expect(await search.evaluate((el: HTMLInputElement) => {
    const probe = document.createElement('span');
    const style = getComputedStyle(el);
    probe.style.cssText = `position:absolute;visibility:hidden;white-space:nowrap;font:${style.font}`;
    probe.textContent = el.placeholder;
    document.body.appendChild(probe);
    const fits = probe.getBoundingClientRect().width <= el.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
    probe.remove();
    return fits;
  })).toBe(true);

  // The status chip is compact: icon plus a short word, the full state in its accessible name.
  const pill = page.locator('a.rq .pill').first();
  await expect(pill.locator('.pill-short')).toBeVisible();
  await expect(pill.locator('.pill-full')).toBeHidden();
  expect(await pill.getAttribute('aria-label')).toContain('Chờ duyệt');

  // The inline filters are gone; one button opens the sheet.
  await expect(page.getByRole('combobox', { name: 'Dự án' })).toHaveCount(0);
  const opener = page.getByRole('button', { name: /^Filters/ });
  await opener.click();
  const sheet = page.getByRole('dialog', { name: 'Bộ lọc' });
  await expect(sheet).toBeVisible();
  await expect(sheet).toHaveAttribute('aria-modal', 'true');
  // Flush with the bottom and both sides once the slide-up has finished.
  await expect.poll(async () => {
    const box = await sheet.boundingBox();
    return !!box && box.x < 1 && Math.abs(box.x + box.width - 390) < 1 && Math.abs(box.y + box.height - 844) < 1;
  }).toBe(true);

  // Choosing a filter updates the count on the button, and the focus stays inside the sheet (trap).
  await sheet.getByRole('combobox', { name: 'Loại yêu cầu' }).selectOption({ index: 1 });
  await page.keyboard.press('Escape');
  await expect(sheet).toBeHidden();
  await expect(opener).toHaveText(/^Filters.*\(1\)/);
  await expect(opener).toBeFocused();

  // Tab never leaves the sheet; "Đặt lại" clears the filter; "Xong" closes it.
  await opener.click();
  for (let i = 0; i < 12; i++) {
    await page.keyboard.press('Tab');
    expect(await page.evaluate(() => !!document.activeElement?.closest('[role=dialog]'))).toBe(true);
  }
  await sheet.getByRole('button', { name: 'Đặt lại' }).click();
  await sheet.getByRole('button', { name: 'Xong' }).click();
  await expect(sheet).toBeHidden();
  await expect(opener).toHaveText(/^Filters\S*[^(]*$/);

  // A tap on the scrim closes it as well.
  await opener.click();
  await expect.poll(async () => (await sheet.boundingBox())?.y ?? 9999).toBeLessThan(744);
  await page.mouse.click(195, 280); // just above the sheet (844 - 548): an owner alert toast may cover the top of the screen
  await expect(sheet).toBeHidden();
  await page.screenshot({ path: 'test-results/mobile-list.png' });
  await page.context().close();
});

test('every page reachable from the navigation fits 390px without cut text', async ({ browser }) => {
  const created = await submitAsPartner(browser, 'Kiểm tra chiều rộng điện thoại');
  const page = await pageAs(browser, 'owner');
  const pages: Array<[string, string]> = [
    ['list', '/'], ['detail', `/r/${created.id}`], ['form', `/r/${created.id}/edit`], ['chat', '/chat'], ['metrics', '/metrics'], ['costs', '/costs'],
    ['app', '/app'], ['privacy', '/privacy'], ['library', '/library'], ['customers', '/customers'], ['machines', '/machines'], ['admin', '/admin'],
  ];
  const report: string[] = [];
  for (const [name, path] of pages) {
    await page.goto(path);
    await page.waitForLoadState('networkidle');
    const problems = await cutThings(page);
    await page.screenshot({ path: `test-results/mobile-${name}.png` });
    if (problems.length) report.push(`${name}: ${problems.join(' | ')}`);
  }
  expect(report).toEqual([]);

  // The pinned action bar of a request sits after the content: scrolled to the end, nothing hides under it.
  await page.goto(`/r/${created.id}`);
  const bar = page.locator('.action-bar');
  if (await bar.count()) {
    const main = page.locator('.main');
    await main.evaluate((el) => { el.scrollTop = el.scrollHeight; });
    const overlap = await page.evaluate(() => {
      const barTop = document.querySelector('.action-bar')!.getBoundingClientRect().top;
      const hidden = Array.from(document.querySelectorAll('.main .card, .main .card *')).filter((el) => {
        const r = el.getBoundingClientRect();
        return r.height > 0 && r.top < barTop && r.bottom > barTop + 1 && el.children.length === 0 && (el.textContent ?? '').trim() !== '';
      });
      return hidden.length;
    });
    expect(overlap).toBe(0);
  }
  await page.context().close();
});
