import { dong, isInfraItem, publicBasis, unitText, usdText, WAIVE_REASON_VI, type WaiveReason } from '../shared';
import type { CostModel, ProjectCost, RequestCost, StatementLineIn } from './costModel';

/** What an issued invoice freezes: the month's cost model as it stood, plus who bills whom. */
export interface Snapshot { month: string; number: string; issued_at: string; provider: string; customer: string; usd_vnd: number | null; plan: string; model: CostModel }

const escapeHtml = (text: string): string => text.replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);
const monthName = (month: string): string => `tháng ${Number(month.slice(5))}/${month.slice(0, 4)}`;

type Status = { label: string; tone: 'charged' | 'free' | 'partial' | 'none'; reason: WaiveReason | null };
const status = (tone: Status['tone'], reason: WaiveReason | null = null): Status =>
  ({ tone, reason, label: { charged: 'Tính phí', free: 'Miễn phí', partial: 'Miễn một phần', none: '—' }[tone] });

/**
 * A line is free when the model named its waiver; invoices issued before RT-1596 carry no reason, so the old rule
 * (charged false, or a package project, never hosting) still decides for them.
 */
function lineStatus(line: StatementLineIn, project: ProjectCost | null): Status {
  if (line.waive_reason) return status('free', line.waive_reason);
  const free = !isInfraItem(line.item) && (line.charged === false || project?.on_package === true);
  return status(free ? 'free' : 'charged');
}

/** Request figures, with the pre-RT-1596 fallbacks: value = labor + design, nothing billed on a package. */
function requestFigures(p: ProjectCost, r: RequestCost): { value: number; charged: number; status: Status } {
  const value = r.value_vnd ?? r.labor_vnd + r.design_vnd;
  const charged = r.charged_vnd ?? (p.on_package || (p.by_request && !r.billable) ? 0 : value);
  const reason = r.waive_reason ?? null;
  const tone = value <= 0 ? 'none' : charged <= 0 ? 'free' : charged < value ? 'partial' : 'charged';
  return { value, charged, status: status(tone, reason) };
}

const statusCell = (s: Status, note = ''): string =>
  `<td class="st"><span class="b ${s.tone}">${s.label}</span>${s.reason ? `<div class="s">${escapeHtml(WAIVE_REASON_VI[s.reason])}</div>` : note ? `<div class="s">${escapeHtml(note)}</div>` : ''}</td>`;
const money = (n: number, struck: boolean): string => `<td class="n${struck ? ' x' : ''}">${dong(n)}</td>`;
const label = (text: string, sub: string): string => `<td>${escapeHtml(text)}${sub ? `<div class="s">${escapeHtml(sub)}</div>` : ''}</td>`;
const qty = (parts: string[]): string => `<td class="q">${parts.length ? parts.map(escapeHtml).join('<br>') : '—'}</td>`;
const HEAD = '<thead><tr><th>Khoản</th><th>SL × Đơn giá</th><th class="n">Thành tiền</th><th>Trạng thái</th></tr></thead>';

function lineRow(line: StatementLineIn, project: ProjectCost | null, usdVnd: number | null, prefix = ''): string {
  const s = lineStatus(line, project);
  const note = s.tone === 'charged' && isInfraItem(line.item) ? 'Hạ tầng luôn tính' : '';
  return `<tr>${label(prefix + line.item, publicBasis(line.basis ?? ''))}${qty(line.usd && usdVnd ? [usdText(line.usd, usdVnd)] : [])}${money(line.amount_vnd, s.tone === 'free')}${statusCell(s, note)}</tr>`;
}

function requestRow(p: ProjectCost, r: RequestCost): string {
  const f = requestFigures(p, r);
  const units = r.units ?? [];
  const priced = units.reduce((t, u) => t + u.amount_vnd, 0);
  const fixed = r.labor_vnd + r.design_vnd - priced;
  const parts = [
    ...units.map((u) => `${u.kind === 'design' ? 'Thiết kế' : 'Nhân công'} ${unitText(u)}`),
    ...(units.length === 0 && r.labor_hours ? [`Nhân công ${r.labor_hours} giờ`] : []),
    ...(units.length === 0 && r.design_hours ? [`Thiết kế ${r.design_hours} giờ`] : []),
    ...(units.length > 0 && fixed > 0 ? [`+ ${dong(fixed)}`] : []),
  ];
  const aiIn = p.by_request && r.value_vnd !== undefined ? Math.max(0, r.value_vnd - r.labor_vnd - r.design_vnd - r.other_vnd) : 0;
  const notes = [
    aiIn > 0 ? `AI ${dong(aiIn)} đã tính trong thành tiền` : '',
    r.ai_vnd - aiIn > 0 ? `AI ${dong(r.ai_vnd - aiIn)} — đã gồm trong dòng AI` : '',
  ].filter(Boolean).join(' · ');
  return `<tr>${label(`${r.code} ${r.title}`, notes)}${qty(parts)}${f.value > 0 ? money(f.value, f.status.tone === 'free') : '<td class="n">—</td>'}${statusCell(f.status)}</tr>`;
}

const subtotal = (value: number, waived: number, pay: number): string =>
  `<tfoot><tr><th colspan="2">Giá trị</th><td class="n">${dong(value)}</td><td></td></tr><tr><th colspan="2">Được miễn</th><td class="n">${waived > 0 ? `−${dong(waived)}` : dong(0)}</td><td></td></tr><tr class="pay"><th colspan="2">Phải trả</th><td class="n">${dong(pay)}</td><td></td></tr></tfoot>`;

function projectSection(p: ProjectCost, usdVnd: number | null): string {
  const reason = p.waive_reason ? ` · ${WAIVE_REASON_VI[p.waive_reason]}` : '';
  const rows = p.lines.map((l) => lineRow(l, p, usdVnd)).join('')
    + (p.requests.length ? `<tr class="g"><th colspan="4">Các yêu cầu (${p.requests.length})</th></tr>${p.requests.map((r) => requestRow(p, r)).join('')}` : '');
  return `<h2>${escapeHtml(p.name + reason)}<span>${dong(p.charged_vnd)}</span></h2>${p.note ? `<p class="s">${escapeHtml(p.note)}</p>` : ''}
<table>${HEAD}<tbody>${rows}</tbody>${subtotal(p.charged_vnd + p.waived_vnd, p.waived_vnd, p.charged_vnd)}</table>`;
}

/** The invoice as a standalone page, in the statement's structure: item, quantity × unit price, amount, billed or free with its reason. */
export function renderInvoice(s: Snapshot): string {
  const m = s.model;
  const cloud = m.cloud.lines.length
    ? `<h2>Hạ tầng cloud<span>${dong(m.cloud.charged_vnd)}</span></h2><table>${HEAD}<tbody>${m.cloud.lines.map((l) => lineRow(l, null, s.usd_vnd, l.project ? `${l.project} · ` : '')).join('')}</tbody>${subtotal(m.cloud.charged_vnd + m.cloud.waived_vnd, m.cloud.waived_vnd, m.cloud.charged_vnd)}</table>` : '';
  const services = m.services.lines.length
    ? `<h2>Dịch vụ bên thứ ba<span>${dong(m.services.charged_vnd)}</span></h2><table>${HEAD}<tbody>${m.services.lines.map((l) => lineRow(l, null, s.usd_vnd)).join('')}</tbody></table>` : '';
  const projectsPay = m.projects.reduce((t, p) => t + p.charged_vnd, 0);
  return `<!doctype html><html lang="vi"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Hóa đơn ${escapeHtml(s.number)}</title><style>
body{font:14px/1.5 system-ui,-apple-system,Segoe UI,sans-serif;color:#1b1f24;max-width:880px;margin:0 auto;padding:24px 16px}
h1{font-size:22px;margin:0}h2{display:flex;justify-content:space-between;gap:16px;font-size:16px;margin:28px 0 6px;padding-bottom:6px;border-bottom:2px solid #1b1f24}
table{width:100%;border-collapse:collapse}th,td{padding:6px 8px 6px 0;border-bottom:1px solid #e3e6ea;vertical-align:top;text-align:left}
thead th{font-size:12px;color:#5b6572;font-weight:600}.n{text-align:right;white-space:nowrap;font-variant-numeric:tabular-nums;padding-left:16px}
.q{font-variant-numeric:tabular-nums;font-size:13px}.x{text-decoration:line-through;color:#8a929c}.s{font-size:12px;color:#5b6572}
.g th{background:#f3f5f7;font-size:12px;color:#5b6572;padding-left:6px}tfoot th{text-align:right;font-weight:500;color:#5b6572}tfoot .pay th,tfoot .pay td{font-weight:700;color:#1b1f24;border-top:2px solid #1b1f24}
.b{display:inline-block;padding:1px 8px;border-radius:999px;font-size:12px;font-weight:600;white-space:nowrap}.b.charged{background:#e8eefc;color:#1d4ed8}.b.free{background:#e7f6ec;color:#166534}.b.partial{background:#fdf3e1;color:#92400e}
.top{display:flex;justify-content:space-between;gap:16px;flex-wrap:wrap;align-items:flex-end}
.eq{display:flex;flex-wrap:wrap;gap:8px 16px;margin-top:20px;padding:12px 16px;background:#f3f5f7;font-variant-numeric:tabular-nums}.eq b{font-size:16px}
.total{margin-top:28px;padding:14px 16px;background:#f3f5f7;display:flex;justify-content:space-between;font-size:18px;font-weight:700}
@media (max-width:600px){thead{display:none}tr{display:block;padding:6px 0;border-bottom:1px solid #e3e6ea}td,th{display:block;border:0;padding:2px 0}.n{text-align:left;padding-left:0}tfoot tr{display:flex;justify-content:space-between}}
@media print{body{padding:0}}</style></head><body>
<div class="top"><div><h1>Hóa đơn ${escapeHtml(monthName(s.month))}</h1><div class="s">Số ${escapeHtml(s.number)} · lập ngày ${escapeHtml(new Date(Date.parse(s.issued_at) + 7 * 3600_000).toISOString().slice(0, 10))}</div></div>
<div class="s" style="text-align:right">Bên lập: ${escapeHtml(s.provider)}<br>Bên thanh toán: ${escapeHtml(s.customer)}${s.usd_vnd ? `<br>Tỷ giá ${s.usd_vnd.toLocaleString('vi-VN')} đ/USD` : ''}</div></div>
<div class="eq"><span>Tổng giá trị <b>${dong(m.gross_vnd)}</b></span><span>− Được miễn (gói/chính sách) <b>${dong(m.waived_vnd)}</b></span><span>= Phải trả <b>${dong(m.total_vnd)}</b></span></div>
${m.projects.map((p) => projectSection(p, s.usd_vnd)).join('')}${cloud}${services}
<div class="total"><span>Tổng thanh toán</span><span>${dong(m.total_vnd)}</span></div>
<p class="s">Đối chiếu: dự án ${dong(projectsPay)} + hạ tầng cloud ${dong(m.cloud.charged_vnd)} + dịch vụ ${dong(m.services.charged_vnd)} = ${dong(projectsPay + m.cloud.charged_vnd + m.services.charged_vnd)}. Dòng gạch ngang là phần được miễn, tính 0 đ; phần AI ghi ở từng yêu cầu đã gồm trong dòng AI của dự án, không cộng thêm.</p></body></html>`;
}
