import { describe, expect, it } from 'vitest';
import { LIMITS, plainText, validateRequestInput } from '../src/shared';

const BASE = { project_id: 'p1', type: 'feature', title: 'Thêm cột ghi chú', priority: 'normal' };

describe('plainText (rich description fallback)', () => {
  it('keeps the words and drops the formatting marks', () => {
    expect(plainText('## Lỗi in\n\n**Phiếu bếp** thiếu *cột* ~~cũ~~ `Ghi chú`\n\n> trích')).toBe('Lỗi in\n\nPhiếu bếp thiếu cột cũ Ghi chú\n\ntrích');
  });
  it('turns pictures into a marker and links into text with their address', () => {
    expect(plainText('Xem ![](att:anh-1.png) và [trang](https://a.vn/x)')).toBe('Xem [ảnh] và trang (https://a.vn/x)');
    expect(plainText('[https://a.vn](https://a.vn)')).toBe('https://a.vn');
  });
  it('removes Markdown escapes and extra blank lines', () => {
    expect(plainText('1\\. giá 5\\*2\n\n\n\nhết')).toBe('1. giá 5*2\n\nhết');
  });
  it('leaves an old plain-text description untouched', () => {
    const old = 'Bước 1: mở màn hình\nBước 2: bấm In - không ra phiếu';
    expect(plainText(old)).toBe(old);
  });
});

describe('description validation', () => {
  it('counts only the readable text toward the minimum', () => {
    const { errors } = validateRequestInput({ ...BASE, description: '**a** ![](att:anh-1.png) ![](att:anh-2.png)' });
    expect(errors.description).toBeTruthy();
  });
  it('accepts a long formatted description up to the description limit', () => {
    const long = `**Mô tả**\n\n${'x'.repeat(LIMITS.textMax + 100)}`;
    expect(validateRequestInput({ ...BASE, description: long }).errors.description).toBeUndefined();
    expect(validateRequestInput({ ...BASE, description: 'y'.repeat(LIMITS.descriptionMax + 1) }).errors.description).toBeTruthy();
  });
});
