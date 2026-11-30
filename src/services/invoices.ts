import { forbidden, invalid, monthOf, notFound, nowIso, type Env } from '../env';
import { billedOrg } from '../deployment';
import { canSeeBilling, isStaff, type Ctx } from './context';
import { getCostMonth } from './work';
import { renderInvoice, type Snapshot } from './invoiceRender';

export { renderInvoice, type Snapshot };
import { withIdempotency } from './idempotency';

export interface InvoiceRow { month: string; number: string; total_vnd: number; issued_at: string; issued_by: string; emailed_at: string | null; email_error: string | null }

const escapeHtml = (text: string): string => text.replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);
const vnd = (n: number): string => `${Math.round(n).toLocaleString('vi-VN')} đ`;
const monthName = (month: string): string => `tháng ${Number(month.slice(5))}/${month.slice(0, 4)}`;
const previousMonth = (month: string): string => (month.endsWith('-01') ? `${Number(month.slice(0, 4)) - 1}-12` : `${month.slice(0, 5)}${String(Number(month.slice(5)) - 1).padStart(2, '0')}`);

export async function listInvoices(ctx: Ctx): Promise<InvoiceRow[]> {
  if (!canSeeBilling(ctx)) throw forbidden();
  const { results } = await ctx.env.DB.prepare(
    'SELECT month, number, total_vnd, issued_at, issued_by, emailed_at, email_error FROM invoices ORDER BY month DESC',
  ).all<InvoiceRow>();
  return results;
}

/**
 * Freezes the month's costs as an invoice. An issued invoice is kept as is unless `replace` asks for a fresh one. With an
 * idempotency key a repeat of the same call returns the first result instead of issuing again (RT-0367).
 */
export async function issueMonthInvoice(
  env: Env, ctx: Ctx, month: string, issuedBy: string, replace = false, idempotencyKey?: string,
): Promise<InvoiceRow> {
  return withIdempotency(env, `invoice:${ctx.actor.id}`, idempotencyKey, { month, replace }, () => freezeMonthInvoice(env, ctx, month, issuedBy, replace));
}

async function freezeMonthInvoice(env: Env, ctx: Ctx, month: string, issuedBy: string, replace: boolean): Promise<InvoiceRow> {
  if (!/^\d{4}-\d{2}$/.test(month)) throw invalid('Tháng phải có dạng YYYY-MM.');
  const billed = billedOrg(env);
  if (billed === '') throw invalid('Hub chưa đặt tổ chức được lập hóa đơn (BILLED_ORG).');
  const existing = await env.DB.prepare('SELECT * FROM invoices WHERE month = ?').bind(month).first<InvoiceRow>();
  if (existing && !replace) return existing;
  // An invoice is always for the billed organisation, whatever the cost page shows its viewer (RT-0391).
  const cost = await getCostMonth(ctx, month, billed);
  if (!cost.statement) throw invalid('Tháng này chưa có bảng tính chi phí để lập hóa đơn.');
  const at = nowIso();
  const customer = await env.DB.prepare('SELECT name FROM orgs WHERE id = ?').bind(billed).first<{ name: string }>();
  const number = existing?.number ?? `AZ-${month}`;
  const statement = cost.statement as { provider?: string; customer?: string; usd_vnd?: number; assumptions?: { ai_plan?: string } };
  const snapshot: Snapshot = {
    month, number, issued_at: at, provider: statement.provider ?? 'SR', customer: statement.customer ?? customer?.name ?? billed,
    usd_vnd: statement.usd_vnd ?? null, plan: statement.assumptions?.ai_plan ?? '', model: cost.model,
  };
  await env.DB.prepare(
    `INSERT INTO invoices (month, number, total_vnd, payload, issued_at, issued_by) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT (month) DO UPDATE SET total_vnd = excluded.total_vnd, payload = excluded.payload, issued_at = excluded.issued_at,
       issued_by = excluded.issued_by, emailed_at = NULL, email_error = NULL`,
  ).bind(month, number, cost.model.total_vnd, JSON.stringify(snapshot), at, issuedBy).run();
  return (await env.DB.prepare('SELECT month, number, total_vnd, issued_at, issued_by, emailed_at, email_error FROM invoices WHERE month = ?').bind(month).first<InvoiceRow>())!;
}

async function loadSnapshot(env: Env, month: string): Promise<Snapshot> {
  const row = await env.DB.prepare('SELECT payload FROM invoices WHERE month = ?').bind(month).first<{ payload: string }>();
  if (!row) throw notFound('Chưa có hóa đơn cho tháng này.');
  return JSON.parse(row.payload) as Snapshot;
}

/** A standalone page: opens in the browser, prints to PDF, or is saved as a file. */
export async function invoiceHtml(ctx: Ctx, month: string): Promise<string> {
  if (!canSeeBilling(ctx)) throw forbidden();
  const env = ctx.env;
  return renderInvoice(await loadSnapshot(env, month));
}

/** Mails the invoice to the partner's active accounts. Records the outcome on the invoice. */
export async function emailInvoice(env: Env, month: string): Promise<{ sent: number; failed: number }> {
  if (!env.EMAIL || !env.EMAIL_FROM) return { sent: 0, failed: 0 };
  const snap = await loadSnapshot(env, month);
  const { results } = await env.DB.prepare("SELECT email, name FROM users WHERE role = 'partner' AND active = 1 ORDER BY email").all<{ email: string; name: string }>();
  const html = renderInvoice(snap);
  const url = `${env.PUBLIC_URL}/costs/${month}`;
  let sent = 0; let failed = 0; let lastError = '';
  for (const user of results) {
    try {
      await env.EMAIL.send({
        from: { email: env.EMAIL_FROM, name: 'Request Tracking' }, to: user.email,
        subject: `Hóa đơn ${monthName(month)} — ${snap.number}: ${vnd(snap.model.total_vnd)}`,
        html: `<p>Chào ${escapeHtml(user.name || 'anh/chị')},</p><p>Hóa đơn ${escapeHtml(monthName(month))} của ${escapeHtml(snap.customer)} đã được lập, tổng thanh toán <b>${vnd(snap.model.total_vnd)}</b>. Bản chi tiết đính kèm; có thể xem và tải lại trên web: <a href="${url}">${url}</a></p>`,
        text: `Hóa đơn ${monthName(month)} (${snap.number}): ${vnd(snap.model.total_vnd)}. Xem và tải lại tại ${url}`,
        attachments: [{ disposition: 'attachment', filename: `hoa-don-${month}.html`, type: 'text/html', content: html }],
      });
      sent++;
    } catch (error) {
      failed++; lastError = String(error);
      console.error(JSON.stringify({ event: 'invoice_mail_failed', month, error: lastError }));
    }
  }
  await env.DB.prepare('UPDATE invoices SET emailed_at = ?, email_error = ? WHERE month = ?')
    .bind(sent > 0 ? nowIso() : null, failed > 0 ? lastError.slice(0, 300) : null, month).run();
  return { sent, failed };
}

/** Cron: from the 1st of a month, issues and mails last month's invoice once its statement is final. */
export async function issueDueMonthInvoice(env: Env, now = Date.now()): Promise<boolean> {
  if (billedOrg(env) === '') return false; // nobody is billed (deployProblems refuses such a production deploy)
  const month = previousMonth(monthOf(new Date(now).toISOString()));
  const have = await env.DB.prepare('SELECT month FROM invoices WHERE month = ?').bind(month).first();
  if (have) return false;
  const statement = await env.DB.prepare('SELECT closed FROM cost_statements WHERE month = ?').bind(month).first<{ closed: number }>();
  if (!statement || statement.closed !== 1) return false;
  const ctx: Ctx = { env, actor: { kind: 'agent', id: 'system:invoice', name: 'Hệ thống', source: 'mcp' } as Ctx['actor'], defer: () => undefined };
  await issueMonthInvoice(env, ctx, month, 'Hệ thống');
  await emailInvoice(env, month);
  return true;
}

export const canManageMonthInvoices = (ctx: Ctx): boolean => {
  if (!isStaff(ctx)) throw forbidden();
  return true;
};
