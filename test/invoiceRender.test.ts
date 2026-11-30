import { describe, expect, it } from 'vitest';
import { buildCostModel, type CostModel } from '../src/services/costModel';
import { renderInvoice, type Snapshot } from '../src/services/invoiceRender';
import { mixedLogs, mixedStatement } from './costModelFixture';

const snap = (model: CostModel): Snapshot => ({
  month: '2026-11', number: 'AZ-2026-11', issued_at: '2026-11-30T10:00:00Z', provider: 'SR', customer: 'Acme', usd_vnd: 26_000, plan: '', model,
});

describe('invoice in statement form (RT-1596)', () => {
  const model = buildCostModel(mixedStatement, mixedLogs);
  const page = renderInvoice(snap(model));

  it('shows value − waived = to pay and the reconciled total', () => {
    expect(page).toContain('Tổng giá trị <b>8.468.000 đ</b>');
    expect(page).toContain('Được miễn (gói/chính sách) <b>5.000.000 đ</b>');
    expect(page).toContain('Phải trả <b>3.468.000 đ</b>');
    expect(page).toContain('Tổng thanh toán</span><span>3.468.000 đ');
  });

  it('prints quantity × unit price and names every waiver', () => {
    expect(page).toContain('Nhân công 2 giờ × 350.000 đ/giờ ×1.2 khẩn cấp');
    for (const label of ['Thuộc gói SPA', 'Nâng cấp agent', 'Dự án nội bộ SR', 'Quản trị nội bộ', 'Tính phí', 'Miễn phí']) expect(page).toContain(label);
    expect(page).toContain('đã gồm trong dòng AI');
  });

  it('never shows the internal AI price factor to the partner', () => {
    const withFactor: CostModel = {
      ...model,
      projects: model.projects.map((p, i) => (i === 0 ? { ...p, lines: p.lines.map((l) => ({ ...l, basis: 'Hub đo từ phiên (×0.45: chỉ tính phần phiên chạy trên máy)' })) } : p)),
    };
    const shown = renderInvoice(snap(withFactor));
    expect(shown).toContain('Hub đo từ phiên');
    expect(shown).not.toContain('×0.45');
  });

  it('still renders an invoice frozen before RT-1596, without reasons or units', () => {
    const old = JSON.parse(JSON.stringify(model)) as CostModel;
    for (const p of old.projects) {
      delete (p as Partial<typeof p>).waive_reason;
      for (const l of p.lines) delete l.waive_reason;
      for (const r of p.requests) for (const k of ['waive_reason', 'value_vnd', 'charged_vnd', 'urgent', 'units'] as const) delete (r as Partial<typeof r>)[k];
    }
    const shown = renderInvoice(snap(old));
    expect(shown).toContain('Hóa đơn tháng 11/2026');
    expect(shown).toContain('Tổng thanh toán</span><span>3.468.000 đ');
    expect(shown).not.toContain('undefined');
    expect(shown).not.toContain('NaN');
  });
});
