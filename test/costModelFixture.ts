import { buildCostModel, type CostLog, type CostModel, type StatementIn } from '../src/services/costModel';

/** A month that touches every waiver rule (RT-1596): its totals are pinned so new output fields never move a number. */
export const mixedStatement: StatementIn = {
  usd_vnd: 26_000,
  projects: [
    { id: 'pad-order', name: 'PDA Order', bill_by_request: true, lines: [{ item: 'Chi phí trí tuệ nhân tạo (AI)', amount_vnd: 900_000, charged: false }] },
    { id: 'checkin', name: 'Acme Check-In Online', lines: [{ item: 'Chi phí trí tuệ nhân tạo (AI)', amount_vnd: 400_000, charged: true }, { item: 'Máy chủ Fly', amount_vnd: 120_000 }] },
    { id: 'spa', name: 'Bông Spa', lines: [{ item: 'Chi phí trí tuệ nhân tạo (AI)', amount_vnd: 300_000, charged: false }, { item: 'Lưu trữ R2', amount_vnd: 20_000, charged: false }] },
    { id: 'rt', name: 'Request Tracking', lines: [{ item: 'Chi phí trí tuệ nhân tạo (AI)', amount_vnd: 700_000, charged: true }, { item: 'Hạ tầng Cloudflare', amount_vnd: 50_000, charged: true }] },
  ],
  cloud: { source: 'Fly', lines: [{ item: 'Máy chủ', project: 'PDA Order', amount_vnd: 210_000, usd: 8.08 }] },
  services: { lines: [{ item: 'SMS OTP', amount_vnd: 33_000 }, { item: 'E-mail', amount_vnd: 5_000, charged: false }] },
};

let nextId = 1;
const at = (project: string, request: number, title: string, kind: string, amount: number, extra: Partial<CostLog> = {}): CostLog => ({
  id: nextId++, request_id: request, task_id: null, project_id: project, month: '2026-11', kind, description: 'việc', hours: null, amount_vnd: amount,
  created_by: 'x', created_at: '2026-11-17T10:00:00Z', request_title: title, project_name: project, ...extra,
} as unknown as CostLog);

export const mixedLogs: CostLog[] = [
  at('PDA Order', 10, 'In phiếu riêng từng món', 'labor', 700_000, { hours: 2 }),
  at('PDA Order', 10, 'In phiếu riêng từng món', 'ai', 95_000),
  at('PDA Order', 11, 'Bông Spa: OTP tại quầy', 'labor', 350_000, { hours: 1 }),
  at('PDA Order', 12, 'Nâng cấp dl-agent: tự cập nhật', 'labor', 175_000, { hours: 0.5 }),
  at('PDA Order', 13, 'Màn hình bếp hiện mã món', 'labor', 350_000, { hours: 1, request_type: 'bug' }),
  at('Acme Check-In Online', 20, 'Thêm chức năng đặt bàn', 'labor', 840_000, { hours: 2, request_priority: 'urgent' }),
  at('Acme Check-In Online', 20, 'Thêm chức năng đặt bàn', 'design', 1_000_000, { hours: 1 }),
  at('Acme Check-In Online', 21, 'KDS: đối chiếu tính năng với bản IIS cũ', 'labor', 350_000, { hours: 1, request_type: 'feature' }),
  at('Acme Check-In Online', 22, 'Phân quyền RBAC cho console quản trị', 'labor', 350_000, { hours: 1 }),
  at('Acme Check-In Online', 23, 'Cấp cho trợ lý AI: Công cụ đọc get_project_ops', 'labor', 175_000, { hours: 0.5 }),
  at('Acme Check-In Online', 24, 'Báo cáo doanh thu theo ca', 'labor', 0, { hours: 1 }),
  at('Bông Spa', 30, 'Đặt lịch hội viên', 'labor', 350_000, { hours: 1 }),
  at('Request Tracking', 40, 'Trang chi phí', 'labor', 500_000, { hours: 1 }),
];

/** The fixture month priced by the model, for the web page tests (web/ may not import src/services itself). */
export const mixedModel = (): CostModel => buildCostModel(mixedStatement, mixedLogs);
