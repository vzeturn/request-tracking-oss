import { describe, expect, it } from 'vitest';
import { emailInvoice, invoiceHtml, issueDueMonthInvoice, issueMonthInvoice, listInvoices } from '../src/services/invoices';
import { ingestStatement } from '../src/services/work';
import { OWNER, ctxOf, testEnv } from './d1';

const statement = (closed: boolean) => ({
  month: '2026-11', closed, total_vnd: 1_500_000, usd_vnd: 26000,
  projects: [{ id: 'a', name: 'Dự án A', lines: [{ item: 'AI', amount_vnd: 1_000_000 }], total_vnd: 1_000_000 }],
  cloud: { lines: [{ item: 'Máy chủ', project: 'Dự án A', amount_vnd: 500_000, charged: true }] },
});

describe('invoices', () => {
  it('freezes the month, renders it and keeps the number on reissue', async () => {
    const env = testEnv();
    await ingestStatement(env, statement(true));
    const ctx = ctxOf(env, OWNER);
    const first = await issueMonthInvoice(env, ctx, '2026-11', 'Owner');
    expect(first.number).toBe('AZ-2026-11');
    expect(first.total_vnd).toBe(1_500_000);
    expect(await issueMonthInvoice(env, ctx, '2026-11', 'Owner')).toMatchObject({ issued_at: first.issued_at });
    expect(await invoiceHtml(ctx, '2026-11')).toContain('Hóa đơn tháng 11/2026');
    expect(await listInvoices(ctx)).toHaveLength(1);
  });
  it('refuses a month without a statement', async () => {
    const env = testEnv();
    await expect(issueMonthInvoice(env, ctxOf(env, OWNER), '2026-10', 'Owner')).rejects.toMatchObject({ code: 'INVALID' });
  });
  it('issues last month on the 1st only once its statement is closed', async () => {
    const env = testEnv();
    const dec1 = Date.parse('2026-12-01T01:00:00Z');
    await ingestStatement(env, statement(false));
    expect(await issueDueMonthInvoice(env, dec1)).toBe(false);
    await ingestStatement(env, statement(true));
    expect(await issueDueMonthInvoice(env, dec1)).toBe(true);
    expect(await issueDueMonthInvoice(env, dec1)).toBe(false);
    expect(await emailInvoice(env, '2026-11')).toEqual({ sent: 0, failed: 0 });
  });
});
