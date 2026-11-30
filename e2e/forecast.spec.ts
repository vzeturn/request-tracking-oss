import { expect, test } from '@playwright/test';
import { ACCOUNTS, BASE_URL } from './accounts.mjs';
import { localSql } from './localSql.mjs';
import { submitAsPartner } from './fixtures';

// Completion forecast (RT-0518 A5): the side panel shows a date range from the real cycle time of similar finished
// requests, warns when it runs past the date told to the partner, and explains itself under "Vì sao?".

const DAY = 86_400_000;
const iso = (ms: number): string => new Date(ms).toISOString();
const quote = (value: string): string => `'${value.replaceAll("'", "''")}'`;

test('the side panel forecasts a completion range and warns of lateness', async ({ browser }) => {
  const now = Date.now();
  // Ten finished features of the same project, 2 to 11 days from approval to delivery, all inside the 90-day window.
  const rows = Array.from({ length: 10 }, (_, i) => {
    const start = now - (30 + i) * DAY;
    const end = start + (2 + i) * DAY;
    return `INSERT INTO requests (project_id, type, title, priority, description, status, requester_email, requester_name, decided_at, started_at, delivered_at, closed_at, created_at, updated_at)
      VALUES ('pad-order', 'feature', ${quote(`Dự báo mẫu ${i}`)}, 'normal', 'Mẫu cho dự báo.', 'accepted', ${quote(ACCOUNTS.partner.email)}, 'An', ${quote(iso(start))}, ${quote(iso(start))}, ${quote(iso(end))}, ${quote(iso(end))}, ${quote(iso(start - DAY))}, ${quote(iso(end))});`;
  });
  localSql(rows.join('\n'));
  const { id } = await submitAsPartner(browser, 'In phiếu theo món (dự báo)');
  // The partner was told tomorrow: the forecast's middle lands well after it.
  const told = new Date(now + 7 * 3_600_000 + DAY).toISOString().slice(0, 10);
  localSql(`UPDATE requests SET status = 'approved', decided_at = ${quote(iso(now))}, planned_date = ${quote(told)}, told_planned_date = ${quote(told)} WHERE id = ${id};`);

  const context = await browser.newContext({ baseURL: BASE_URL, locale: 'vi-VN', deviceScaleFactor: 2, viewport: { width: 1280, height: 1000 } });
  await context.addCookies([{ name: 'rt_session', value: ACCOUNTS.owner.token, url: BASE_URL }]);
  const page = await context.newPage();
  await page.goto(`/r/${id}`);
  const panel = page.locator('aside.sticky');
  await expect(panel.getByText('Dự kiến bàn giao')).toBeVisible();
  // Evidence shots (deviceScaleFactor 2): FORECAST_BEFORE on code without the forecast, FORECAST_SHOT once it shows.
  if (process.env.FORECAST_BEFORE) { await panel.screenshot({ path: process.env.FORECAST_BEFORE }); return; }

  const row = panel.getByTestId('forecast');
  await expect(row.getByText('Dự báo xong')).toBeVisible();
  if (process.env.FORECAST_SHOT) await panel.screenshot({ path: process.env.FORECAST_SHOT });
  await expect(row.getByText(/\d{2}\/\d{2} – \d{2}\/\d{2}/)).toBeVisible();
  await expect(row.getByText(/dựa trên 10 yêu cầu/)).toBeVisible();
  await expect(row.getByText(/Có thể trễ so với ngày hẹn/)).toBeVisible();
  await row.getByText('Vì sao?').click();
  await expect(row.getByText(/cùng dự án/)).toBeVisible();
  await row.getByRole('button', { name: 'Bỏ' }).click();
  await expect(panel.getByTestId('forecast')).toHaveCount(0);
  await context.close();
});
