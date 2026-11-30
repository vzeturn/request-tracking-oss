import { describe, expect, it } from 'vitest';
import { buildCostModel, isAgentWork, isPdaRegression, laborRates, type CostLog, type StatementIn } from '../src/services/costModel';

const log = (id: number, request_id: number, title: string, kind: string, amount_vnd: number): CostLog => ({
  id, request_id, task_id: null, project_id: 'pad-order', month: '2026-11', kind, description: '', hours: null, amount_vnd,
  created_by: 'x', created_at: '2026-11-17T10:00:00Z', request_title: title, project_name: 'PDA',
} as unknown as CostLog);

describe('package project billed by request', () => {
  const statement: StatementIn = {
    projects: [{ id: 'pad-order', name: 'PDA', bill_by_request: true, lines: [{ item: 'AI', amount_vnd: 900, charged: false }] }],
  };
  it('charges requests outside the Spa package and keeps Spa ones free', () => {
    const model = buildCostModel(statement, [
      log(1, 1, 'In phiếu riêng từng món', 'labor', 10_000), log(2, 1, 'In phiếu riêng từng món', 'ai', 95_000),
      log(3, 17, 'Bông Spa: OTP tại quầy', 'labor', 50_000), log(4, 17, 'Bông Spa: OTP tại quầy', 'ai', 70_000),
    ]);
    const project = model.projects[0]!;
    expect(project.by_request).toBe(true);
    expect(project.charged_vnd).toBe(105_000);
    expect(project.requests.map((r) => r.billable)).toEqual([true, false]);
    expect(project.on_package).toBe(false);
  });
});

describe('dl-agent upgrade work is never billed to a partner', () => {
  const statement: StatementIn = {
    projects: [{ id: 'acme-checkin', name: 'PDA', lines: [{ item: 'AI', amount_vnd: 900, charged: true }] }],
  };
  it('moves agent requests from the charge to the waived amount and flags them not billable', () => {
    const project = buildCostModel(statement, [
      log(1, 1, 'In phiếu riêng từng món', 'labor', 10_000),
      log(2, 2, 'Nâng cấp dl-agent: tự cập nhật', 'labor', 40_000), log(3, 2, 'Nâng cấp dl-agent: tự cập nhật', 'ai', 5_000),
    ]).projects[0]!;
    expect(project.charged_vnd).toBe(900 + 10_000);
    expect(project.waived_vnd).toBe(40_000);
    expect(project.requests.map((r) => r.billable)).toEqual([true, false]);
  });
  it('also waives them on a project billed per request', () => {
    const byRequest: StatementIn = { projects: [{ id: 'pad-order', name: 'PDA', bill_by_request: true, lines: [] }] };
    const project = buildCostModel(byRequest, [log(1, 2, 'Agent DevLibrary: cập nhật bản mới', 'labor', 40_000)]).projects[0]!;
    expect(project.charged_vnd).toBe(0);
    expect(project.requests[0]!.billable).toBe(false);
  });
});

describe('classification of free agent / hub work', () => {
  it.each([
    ['Port lệnh sync.verify sang agent Rust (dl-agent) sau khi gỡ agent .NET', true],
    ['Cảnh báo Acme E-Invoice: Lệnh ghi số hoá đơn về POS không được agent xác nhận', true],
    ['Coral Nha Trang: cài dl-agent tại máy chủ khách và gắn pms-site', true],
    ['Cấp cho trợ lý AI: Công cụ đọc get_project_ops', true],
    ['Công cụ ops chỉ đọc: tên miền (host) gắn với tenant của E-Invoice', true],
    ['Nâng cấp năng lực dự án: Read-only ops tool that lists host-to-tenant bindings', true],
    ['Phân quyền RBAC cho console quản trị của chủ dự án', true],
    ['Giám sát lỗi Sentry và sao lưu dữ liệu tenant', true],
    ['Thêm chức năng đặt bàn cho khách của khách sạn', false],
    ['Đấu nối pms.coralhotel.example cho Coral Nha Trang (custom hostname, route, tenant domain, gắn agent)', false],
    ['PMS cloud: throughput & congestion hardening before agent sync goes live', false],
    ['BlueBay: room charge payment + guest signature on the bill (site_sync)', false],
  ])('%s -> free=%s', (title, free) => {
    expect(isAgentWork(title)).toBe(free);
  });
});

describe('PadOrder IIS-era functions and our own defects are never billed', () => {
  const statement: StatementIn = { projects: [{ id: 'pad-order', name: 'PDA', lines: [{ item: 'AI', amount_vnd: 900, charged: true }] }] };
  const typed = (id: number, title: string, type: string, amount: number): CostLog => ({ ...log(id, id, title, 'labor', amount), request_type: type });
  it('waives bugs and IIS parity requests, keeps new features billed', () => {
    const project = buildCostModel(statement, [
      typed(1, 'Màn hình bếp hiện mã món', 'bug', 20_000),
      typed(2, 'KDS: đối chiếu tính năng với bản IIS cũ', 'feature', 30_000),
      typed(3, 'Tính năng mới hoàn toàn', 'feature', 10_000),
    ]).projects[0]!;
    expect(project.requests.map((r) => r.billable)).toEqual([false, false, true]);
    expect(project.waived_vnd).toBe(50_000);
    expect(project.charged_vnd).toBe(900 + 10_000);
  });
  it('does not touch bugs of other projects', () => {
    expect(isPdaRegression('SEA-PMS', 'x', 'bug')).toBe(false);
    expect(isPdaRegression('Acme Check-In Online', 'x', 'bug')).toBe(true);
  });
});

describe('package project not billed by request', () => {
  it('waives priced work logged on its requests', () => {
    const statement: StatementIn = {
      projects: [{ id: 'pad-order', name: 'PDA', lines: [{ item: 'AI', amount_vnd: 900, charged: false }] }],
    };
    const project = buildCostModel(statement, [log(1, 155, 'lấy lại tài khoản', 'labor', 35_000)]).projects[0]!;
    expect(project.charged_vnd).toBe(0);
    expect(project.waived_vnd).toBe(35_900);
    expect(project.on_package).toBe(true);
  });

  it('still charges logged work on a project whose statement lines are charged', () => {
    const statement: StatementIn = {
      projects: [{ id: 'pad-order', name: 'PDA', lines: [{ item: 'AI', amount_vnd: 900, charged: true }] }],
    };
    const project = buildCostModel(statement, [log(1, 9, 'x', 'labor', 35_000)]).projects[0]!;
    expect(project.charged_vnd).toBe(35_900);
  });
});

describe('laborRates (RT-0173)', () => {
  const promo = {
    month: '2026-11',
    assumptions: {
      owner_hourly_vnd: 350_000, owner_hourly_standard_vnd: 500_000,
      owner_hourly_promo_label: 'Khuyến mãi đến hết 2026', owner_hourly_promo_until: '2026-12', design_hourly_vnd: 1_000_000,
    },
  };

  it('bills the partner the promotional rate within the promotion', () => {
    expect(laborRates(promo, '2026-11', true)).toEqual({ labor: 350_000, design: 1_000_000 });
    expect(laborRates(promo, '2026-12', true).labor).toBe(350_000);
  });

  it('returns to the standard rate after the promotion even before a new statement exists', () => {
    expect(laborRates(promo, '2027-01', true).labor).toBe(500_000);
  });

  it('keeps other organisations on the standard rate', () => {
    expect(laborRates(promo, '2026-11', false).labor).toBe(500_000);
  });

  it('falls back to the published default without a statement', () => {
    expect(laborRates(null, '2026-11', true)).toEqual({ labor: 350_000, design: 1_000_000 });
    expect(laborRates(null, '2027-01', true)).toEqual({ labor: 500_000, design: 1_000_000 });
    expect(laborRates(null, '2026-11', false).labor).toBe(500_000);
    expect(laborRates({ assumptions: { owner_hourly_vnd: 600_000 } }, '2026-11', true)).toEqual({ labor: 600_000, design: 1_000_000 });
  });
});

describe('measured AI per request', () => {
  it('shows the larger of logged and measured AI', () => {
    const statement: StatementIn = { projects: [{ id: 'pad-order', name: 'PDA', lines: [{ item: 'AI', amount_vnd: 1, charged: true }] }] };
    const model = buildCostModel(statement, [log(1, 5, 'x', 'labor', 10)], { 'RT-0005': 777 });
    expect(model.projects[0]!.requests[0]!.ai_vnd).toBe(777);
  });
});

import { firstSlotAfter } from '../src/services/costAi';
describe('firstSlotAfter', () => {
  it('rounds a generation time up to the next 8-hour slot (Vietnam time)', () => {
    expect(firstSlotAfter(Date.parse('2026-11-21T16:25+07:00'))).toEqual({ day: '2026-11-22', slot: 0 });
    expect(firstSlotAfter(Date.parse('2026-11-21T09:00+07:00'))).toEqual({ day: '2026-11-21', slot: 16 });
  });
});

describe('AI allocated to completed requests', () => {
  it('splits what is left of the project AI line over requests without their own AI', () => {
    const statement: StatementIn = { projects: [{ id: 'pad-order', name: 'PDA', lines: [{ item: 'Chi phí trí tuệ nhân tạo (AI)', amount_vnd: 1000, charged: true }] }] };
    const done = [1, 2, 3].map((id) => ({ request_id: id, project_name: 'PDA', title: 't' }));
    const project = buildCostModel(statement, [], { 'RT-0001': 400 }, done).projects[0]!;
    expect(project.requests.map((r) => r.ai_vnd)).toEqual([400, 300, 300]);
    expect(project.requests.map((r) => r.ai_allocated)).toEqual([false, true, true]);
    expect(project.charged_vnd).toBe(1000);
  });
});

import { mixedLogs, mixedStatement } from './costModelFixture';
describe('waiver reasons and per-request figures (RT-1596)', () => {
  const model = buildCostModel(mixedStatement, mixedLogs);
  const project = (name: string) => model.projects.find((p) => p.name === name)!;
  const reasons = (name: string) => Object.fromEntries(project(name).requests.map((r) => [r.request_id, r.waive_reason]));

  it('keeps every total exactly as before the reasons were added', () => {
    expect([model.total_vnd, model.gross_vnd, model.waived_vnd]).toEqual([3_468_000, 8_468_000, 5_000_000]);
    expect([model.cloud.charged_vnd, model.cloud.waived_vnd, model.services.charged_vnd]).toEqual([210_000, 0, 33_000]);
    expect(model.projects.map((p) => [p.name, p.charged_vnd, p.waived_vnd, p.logged_vnd, p.on_package, p.by_request])).toEqual([
      ['Acme Check-In Online', 2_360_000, 1_375_000, 1_840_000, false, false],
      ['PDA Order', 795_000, 1_775_000, 795_000, false, true],
      ['Request Tracking', 50_000, 1_200_000, 0, true, false],
      ['Bông Spa', 20_000, 650_000, 0, true, false],
    ]);
    expect(model.projects.map((p) => p.requests.map((r) => r.billable))).toEqual([
      [true, false, false, false, true], [true, false, false, false], [true], [true],
    ]);
  });

  it('names the rule behind each waived request on a project billed by request', () => {
    expect(reasons('PDA Order')).toEqual({ 10: null, 11: 'spa_package', 12: 'agent_upgrade', 13: 'pda_regression' });
  });

  it('names the rule behind each waived request on a project billed as a whole', () => {
    expect(reasons('Acme Check-In Online')).toEqual({ 20: null, 21: 'pda_regression', 22: 'admin_internal', 23: 'admin_internal', 24: 'logged_free' });
    expect(reasons('Bông Spa')).toEqual({ 30: 'package_project' });
    expect(reasons('Request Tracking')).toEqual({ 40: 'sr_internal' });
  });

  it('names the rule on waived lines and leaves hosting unwaived', () => {
    const lineReasons = (name: string) => project(name).lines.map((l) => l.waive_reason ?? null);
    expect(lineReasons('PDA Order')).toEqual(['spa_package']);
    expect(lineReasons('Acme Check-In Online')).toEqual([null, null]);
    expect(lineReasons('Bông Spa')).toEqual(['package_project', null]);
    expect(lineReasons('Request Tracking')).toEqual(['sr_internal', null]);
    expect(model.projects.map((p) => p.waive_reason)).toEqual([null, null, 'sr_internal', 'package_project']);
  });

  it('gives each request its value and charge so the rows add up to the project', () => {
    for (const p of model.projects) {
      const lines = p.lines.reduce((t, l) => t + l.amount_vnd, 0);
      const chargedLines = p.lines.filter((l) => !l.waive_reason).reduce((t, l) => t + l.amount_vnd, 0);
      expect(lines + p.requests.reduce((t, r) => t + r.value_vnd, 0)).toBe(p.charged_vnd + p.waived_vnd);
      expect(chargedLines + p.requests.reduce((t, r) => t + r.charged_vnd, 0)).toBe(p.charged_vnd);
    }
    const checkin = project('Acme Check-In Online').requests;
    expect(checkin.map((r) => [r.value_vnd, r.charged_vnd])).toEqual([[1_840_000, 1_840_000], [350_000, 0], [350_000, 0], [175_000, 0], [500_000, 0]]);
  });

  it('shows hours × unit price and the urgent surcharge where it applied', () => {
    const urgent = project('Acme Check-In Online').requests[0]!;
    expect(urgent.urgent).toBe(true);
    expect(urgent.units).toEqual([
      { kind: 'labor', hours: 2, unit_vnd: 420_000, base_vnd: 350_000, factor: 1.2, amount_vnd: 840_000 },
      { kind: 'design', hours: 1, unit_vnd: 1_000_000, base_vnd: 1_000_000, factor: 1, amount_vnd: 1_000_000 },
    ]);
    const free = project('Acme Check-In Online').requests[4]!;
    expect(free.urgent).toBe(false);
    expect(free.units).toEqual([{ kind: 'labor', hours: 1, unit_vnd: 500_000, base_vnd: 500_000, factor: 1, amount_vnd: 500_000 }]);
  });
});
