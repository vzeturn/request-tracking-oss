import { createElement, type ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it } from 'vitest';
import { mixedModel } from '../../../../test/costModelFixture';
import type { CostModel } from '../../api';
import { CostLegend, CostSummary, Reconcile } from './CostSummary';
import { ProjectStatement } from './ProjectStatement';
import { groups, lineBasis, reconcile, requestQty, requestStatus } from './statement';

const model = mixedModel() as unknown as CostModel;
const project = (name: string) => model.projects.find((p) => p.name === name)!;
const html = (node: ReactElement): string => renderToStaticMarkup(createElement(MemoryRouter, null, node));

describe('cost statement summary (RT-1596)', () => {
  it('splits the month into projects, cloud and services that add up to value, waiver and total', () => {
    const g = groups(model);
    expect(g.map((x) => x.key)).toEqual(['projects', 'cloud', 'services']);
    expect(g.reduce((t, x) => t + x.value, 0)).toBe(model.gross_vnd);
    expect(g.reduce((t, x) => t + x.waived, 0)).toBe(model.waived_vnd);
    expect(g.reduce((t, x) => t + x.pay, 0)).toBe(model.total_vnd);
  });

  it('reconciles a consistent month and flags one that does not add up', () => {
    expect(reconcile(model)).toMatchObject({ ok: true, sum: 3_468_000, total: 3_468_000, mismatches: [] });
    const broken: CostModel = { ...model, total_vnd: model.total_vnd + 1_000, projects: model.projects.map((p, i) => (i === 0 ? { ...p, charged_vnd: p.charged_vnd + 1_000 } : p)) };
    const r = reconcile(broken);
    expect(r.ok).toBe(false);
    expect(r.mismatches).toEqual([{ name: 'Acme Check-In Online', rows: 2_360_000, total: 2_361_000 }]);
    const shown = html(createElement(Reconcile, { model: broken }));
    expect(shown).toContain('role="alert"');
    expect(shown).toContain('Lệch');
    expect(html(createElement(Reconcile, { model }))).toContain('Khớp');
  });

  it('shows the equation value − waived = to pay in VND', () => {
    const shown = html(createElement(CostSummary, { model }));
    expect(shown).toContain('8.468.000 đ');
    expect(shown).toContain('5.000.000 đ');
    expect(shown).toContain('3.468.000 đ');
    expect(shown).toContain('Tổng giá trị');
    expect(shown).toContain('Được miễn (gói/chính sách)');
  });
});

describe('project statement rows (RT-1596)', () => {
  it('labels each waived row with its named rule', () => {
    const shown = html(createElement(ProjectStatement, { project: project('PDA Order'), partner: false }));
    for (const label of ['Thuộc gói SPA', 'Nâng cấp agent', 'Lỗi bản IIS/PDA — không tính', 'Tính phí', 'Miễn phí']) expect(shown).toContain(label);
    expect(html(createElement(ProjectStatement, { project: project('Request Tracking'), partner: false }))).toContain('Dự án nội bộ SR');
    expect(html(createElement(ProjectStatement, { project: project('Acme Check-In Online'), partner: false }))).toContain('Quản trị nội bộ');
    expect(html(createElement(ProjectStatement, { project: project('Acme Check-In Online'), partner: false }))).toContain('Hạ tầng luôn tính');
  });

  it('prints hours × unit price with the urgent surcharge apart', () => {
    const urgent = project('Acme Check-In Online').requests[0]!;
    expect(requestQty(urgent)).toEqual(['Nhân công 2 giờ × 350.000 đ/giờ ×1.2 khẩn cấp', 'Thiết kế 1 giờ × 1.000.000 đ/giờ']);
    expect(html(createElement(ProjectStatement, { project: project('Acme Check-In Online'), partner: false }))).toContain('×1.2 khẩn cấp');
  });

  it('marks AI on a request as display only and keeps statuses straight', () => {
    const pda = project('PDA Order');
    expect(pda.requests.map(requestStatus)).toEqual(['charged', 'free', 'free', 'free']);
    expect(html(createElement(ProjectStatement, { project: pda, partner: false }))).toContain('đã tính trong thành tiền');
  });

  it('hides internal derivations from partners', () => {
    const line = { item: 'Chi phí trí tuệ nhân tạo (AI)', basis: 'Hub đo từ phiên (×0.45: chỉ tính phần phiên chạy trên máy, phiên cloud = 0)', amount_vnd: 1 };
    expect(lineBasis(line, true)).toBe('Hub đo từ phiên');
    expect(lineBasis(line, false)).toContain('×0.45');
  });

  it('explains how it is calculated with the month rates', () => {
    const shown = renderToStaticMarkup(createElement(CostLegend, { statement: null }));
    expect(shown).toContain('350.000 đ');
    expect(shown).toContain('12/2026');
    expect(shown).toContain('×1.2');
  });
});
