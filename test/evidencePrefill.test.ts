import { describe, expect, it } from 'vitest';
import type { AcceptReviewDto, AutoEvidenceItem, EvidenceItem } from '../src/shared';
import { prefillBoxes, type PrefillSources } from '../src/services/evidencePrefill';
import { assistActive } from '../src/services/deliverAssist';

/** RT-1533: evidence boxes prefilled from the hub's own evidence (pure part). */

const TESTS_OK: AutoEvidenceItem = { key: 'tests', state: 'ok', detail: '42 đạt, 0 lỗi (pnpm vitest run)' };
const CODE_OK: AutoEvidenceItem = { key: 'code', state: 'ok', detail: 'PR: https://github.com/o/r/pull/9', link: 'https://github.com/o/r/pull/9' };
const DEPLOY_MISSING: AutoEvidenceItem = { key: 'deploy', state: 'missing', detail: 'Chưa có bản phát hành nào gắn với yêu cầu này.' };

function review(rows: { criterion: string; status: string; evidence: string; override?: 'met' | 'not_met' | 'dismissed' }[]): AcceptReviewDto {
  return {
    check_id: 7, state: 'missing_evidence', summary: 's', at: '2026-11-27T00:00:00Z', effective: 'missing_evidence', can_override: false, current: false,
    rows: rows.map((r) => ({
      criterion: r.criterion, status: r.status, evidence: r.evidence, needed: '', provider: 'team',
      override: r.override ? { decision: r.override, note: 'n', actor: 'a', at: 't' } : null,
    })),
  } as unknown as AcceptReviewDto;
}

const none: PrefillSources = { review: null, auto: [] };
const box = (criterion: string, text: string, extra: Partial<EvidenceItem> = {}): EvidenceItem =>
  ({ criterion, na: false, text, links: [], attachment_ids: [], ...extra });

describe('RT-1533 assistActive: the switch runs until its expiry', () => {
  const now = Date.parse('2026-11-28T00:00:00Z');
  it('is off when empty, unreadable or past, on before the expiry', () => {
    expect(assistActive('', now)).toBe(false);
    expect(assistActive('soon', now)).toBe(false);
    expect(assistActive('2026-11-27T23:59:59Z', now)).toBe(false);
    expect(assistActive(' 2026-12-31T00:00:00Z ', now)).toBe(true);
  });
});

describe('RT-1533 prefillBoxes', () => {
  it('fills an empty criterion from the matching gathered evidence and keeps its link', () => {
    const out = prefillBoxes(['Kiểm thử tự động đạt hết', 'Có PR cho thay đổi'], [], { review: null, auto: [TESTS_OK, CODE_OK] });
    expect(out.filled).toBe(2);
    expect(out.complete).toBe(true);
    expect(out.boxes[0].text).toContain('Kiểm thử: 42 đạt, 0 lỗi');
    expect(out.boxes[1].links).toEqual(['https://github.com/o/r/pull/9']);
  });

  it('never uses gathered evidence that is not ok, nor one unrelated to the criterion', () => {
    const out = prefillBoxes(['Đã triển khai lên production', 'Có công tắc bật tắt theo máy in'], [], { review: null, auto: [DEPLOY_MISSING, TESTS_OK] });
    expect(out.filled).toBe(0);
    expect(out.complete).toBe(false);
    expect(out.boxes.map((b) => b.text)).toEqual(['', '']);
  });

  it('takes what the last AI check saw on a criterion it found met, never one it found not met', () => {
    const sources = { review: review([
      { criterion: 'Có công tắc bật tắt theo máy in', status: 'met', evidence: 'Ảnh màn hình cài đặt máy in có công tắc mới.' },
      { criterion: 'In 3 phiếu món', status: 'not_met', evidence: 'Chỉ thấy 1 phiếu.' },
      { criterion: 'Phiếu có giờ in', status: 'met', evidence: 'Phiếu in có giờ 10:42.', override: 'not_met' },
    ]), auto: [] };
    const out = prefillBoxes(['Có công tắc bật tắt theo máy in', 'In 3 phiếu món', 'Phiếu có giờ in'], [], sources);
    expect(out.filled).toBe(1);
    expect(out.boxes[0].text).toContain('Kiểm AI #7');
    expect(out.boxes[0].text).toContain('công tắc mới');
    expect(out.boxes[1].text).toBe('');
    expect(out.boxes[2].text).toBe('');
  });

  it('leaves a complete or not-applicable box of the team as it is and only adds to an incomplete one', () => {
    const given = [
      box('Kiểm thử tự động đạt hết', 'Chạy pnpm test trên máy, 42 ca đạt hết.'),
      box('Có PR cho thay đổi', 'Không có mã nguồn ở việc này.', { na: true }),
      box('Kiểm thử e2e', 'Đã chạy'),
    ];
    const out = prefillBoxes(['Kiểm thử tự động đạt hết', 'Có PR cho thay đổi', 'Kiểm thử e2e'], given, { review: null, auto: [TESTS_OK, CODE_OK] });
    expect(out.filled).toBe(1);
    expect(out.boxes[0]).toEqual(given[0]);
    expect(out.boxes[1]).toEqual(given[1]);
    expect(out.boxes[2].text.startsWith('Đã chạy\n')).toBe(true);
    expect(out.complete).toBe(true);
  });

  it('fills nothing without sources', () => {
    expect(prefillBoxes(['A tiêu chí'], [], none)).toMatchObject({ filled: 0, complete: false });
  });
});
