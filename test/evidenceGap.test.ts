import { describe, expect, it } from 'vitest';
// @ts-expect-error plain ES module without types
import { CLASSES, classifyRow, collectGaps, renderReport, selectCandidates } from '../scripts/evidenceGapCore.mjs';

const row = (status: string, provider: string, criterion: string, needed: string) => ({ status, provider, criterion, needed });

describe('classifyRow', () => {
  it('names a dependent RT that must run again (RT-1409 shape)', () => {
    const r = classifyRow(row('needs_evidence', 'owner', 'RT-1400 được xử lý tiếp mà không còn bị chặn', 'Kết quả chạy lại RT-1400 cho thấy không còn báo thiếu công cụ.'), 'RT-1409');
    expect(r.primary).toBe('dependent_rt');
    expect(r.depends_on).toEqual(['RT-1400']);
  });
  it('does not count the own code or a bare mention as a dependency', () => {
    expect(classifyRow(row('needs_evidence', 'team', 'Sửa theo RT-1409', 'Nhật ký chạy test'), 'RT-1409').primary).toBe('test_log');
  });
  it('flags missing sample data on a demo tenant', () => {
    expect(classifyRow(row('needs_evidence', 'partner', 'Trợ lý đọc được folio', 'Một folio có giường phụ lớn hơn 0, kèm nhật ký truy cập'), 'RT-1409').primary).toBe('sample_data');
    expect(classifyRow(row('needs_evidence', 'team', 'Luồng thật', 'demo không có đặt phòng thử'), 'RT-1421').primary).toBe('sample_data');
  });
  it('flags a UI never exercised', () => {
    expect(classifyRow(row('needs_evidence', 'partner', 'Room Charge chọn sẵn khách', 'Ảnh chụp hoặc video trên PDA cho thấy khách folio được chọn sẵn'), 'RT-1424').primary).toBe('ui_screens');
  });
  it('flags a rollout that has not reached the site', () => {
    expect(classifyRow(row('not_met', 'partner', 'Đã triển khai lên production', 'Heartbeat của agent báo bản mới'), 'RT-1413').primary).toBe('rollout_pending');
    expect(classifyRow(row('needs_evidence', 'team', 'Cảnh báo đã hết', 'Kết quả công cụ sau khi agent được cập nhật'), 'RT-1435').primary).toBe('rollout_pending');
  });
  it('flags a live read that must be repeated', () => {
    expect(classifyRow(row('not_met', 'team', 'Chạy lại ma trận phủ', 'Kết quả chạy lại ma trận phủ không còn báo thiếu'), 'RT-1381').primary).toBe('reread_live');
  });
  it('flags test logs and owner or legal filings', () => {
    expect(classifyRow(row('needs_evidence', 'team', 'Có test hồi quy', 'Danh sách test trong PR #237'), 'RT-1369').primary).toBe('test_log');
    expect(classifyRow(row('not_met', 'owner', 'DPA đã ký', 'Bản DPA đã chấp nhận và lưu'), 'RT-1275').primary).toBe('owner_legal');
  });
  it('treats an owner row that asks for a demo screenshot as a UI gap, not a filing', () => {
    expect(classifyRow(row('not_met', 'owner', 'Ảnh chụp từng màn trên bản demo', 'Ảnh trên demo cho thấy cả hai màn có dữ liệu'), 'RT-1226').primary).toBe('ui_screens');
  });
  it('asks for a live read-back when the fix is not read on the running system', () => {
    expect(classifyRow(row('not_met', 'team', 'Sửa lỗ hổng', 'Thay đổi kèm kết quả đọc lại trên hệ thống đang chạy.'), 'RT-1281').primary).toBe('reread_live');
  });
  it('flags what only a real site can show', () => {
    expect(classifyRow(row('external', 'partner', 'Ghi chú in ra', 'Ảnh phiếu bếp thật tại cửa hàng'), 'RT-1405').primary).toBe('real_site');
  });
  it('falls back to partner_confirm and unclassified', () => {
    expect(classifyRow(row('needs_evidence', 'partner', 'Bảng tuỳ chọn', 'Người gửi xác nhận bảng này có thể vắng'), 'RT-1381').primary).toBe('partner_confirm');
    expect(classifyRow(row('needs_evidence', 'team', 'x', 'y'), 'RT-1').primary).toBe('unclassified');
  });
  it('every class has a capability entry', () => {
    for (const id of Object.keys(CLASSES)) expect(CLASSES[id].capability.length).toBeGreaterThan(10);
  });
});

const detail = (code: string, status: string, pcn: boolean, rows: unknown[] | null, extra: Record<string, unknown> = {}) => ({
  code, project_id: 'p', status, title: 't ' + code, partner_check: pcn ? 'x' : '', verification: '', accept_review: rows ? { effective: 'missing_evidence', rows } : null, ...extra,
});

describe('selectCandidates', () => {
  it('takes delivered requests and in-progress ones with a partner check, nothing else', () => {
    const list = [
      { code: 'A', status: 'delivered', partner_check_needed: false },
      { code: 'B', status: 'in_progress', partner_check_needed: true },
      { code: 'C', status: 'in_progress', partner_check_needed: false },
      { code: 'D', status: 'accepted', partner_check_needed: true },
    ];
    expect(selectCandidates(list).map((r: { code: string }) => r.code)).toEqual(['A', 'B']);
  });
});

describe('collectGaps', () => {
  it('skips met rows and groups the rest by class', () => {
    const gaps = collectGaps([
      detail('RT-1', 'delivered', true, [row('met', 'team', 'ok', ''), row('needs_evidence', 'partner', 'a', 'Ảnh chụp màn hình')]),
      detail('RT-2', 'in_progress', true, [row('needs_evidence', 'team', 'b', 'Nhật ký chạy test')]),
    ]);
    expect(gaps.by_class.ui_screens.map((x: { code: string }) => x.code)).toEqual(['RT-1']);
    expect(gaps.by_class.test_log.map((x: { code: string }) => x.code)).toEqual(['RT-2']);
    expect(gaps.requests).toBe(2);
  });
  it('treats a delivered request with no review as one gap from its verification text', () => {
    const gaps = collectGaps([detail('RT-3', 'delivered', true, null, { verification: 'Chưa chạy luồng thật vì demo không có đặt phòng thử.' })]);
    expect(gaps.by_class.sample_data[0].code).toBe('RT-3');
  });
  it('ignores a request whose review is fully met', () => {
    expect(collectGaps([detail('RT-4', 'delivered', true, [row('met', 'team', 'ok', '')])]).requests).toBe(0);
  });
});

describe('renderReport', () => {
  it('lists each class with its request codes and capability', () => {
    const text = renderReport(collectGaps([detail('RT-1', 'delivered', true, [row('needs_evidence', 'partner', 'a', 'Ảnh chụp màn hình')])]));
    expect(text).toContain('ui_screens');
    expect(text).toContain('RT-1');
    expect(text).toContain(CLASSES.ui_screens.capability);
  });
});
