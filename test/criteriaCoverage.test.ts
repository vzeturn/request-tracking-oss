import { describe, expect, it } from 'vitest';
import { coverage, coverageGap, splitCriteria } from '../src/services/criteriaCoverage';
import { createRequest } from '../src/services/requests';
import { act } from '../src/services/workflow';
import { AGENT, FEATURE, OWNER, PARTNER, ctxOf, testEnv } from './d1';

const CRITERIA = 'Order 3 món in ra 1 phiếu tổng và 3 phiếu món\nCông tắc bật tắt theo máy in';

describe('acceptance criteria coverage (RT-0862)', () => {
  it('splits criteria by line, keeping their own numbers', () => {
    expect(splitCriteria('1. Phiếu tổng in đúng\n\n- (3) Công tắc theo máy in\nTiêu chí cuối cùng')).toEqual([
      { number: 1, text: 'Phiếu tổng in đúng' },
      { number: 3, text: 'Công tắc theo máy in' },
      { number: 3, text: 'Tiêu chí cuối cùng' },
    ]);
  });

  it('covers a criterion by its number or by keyword overlap, folding diacritics', () => {
    expect(coverage(CRITERIA, '1. Đã thử: đạt.\n(2) Tắt máy bếp thì không in.').uncovered).toEqual([]);
    expect(coverage(CRITERIA, 'In thử order 3 mon: 1 phieu tong + 3 phieu mon.\nCong tac may in: tat thi khong in, bat thi in.').uncovered).toEqual([]);
  });

  it('names what is missing and refuses a single line for several criteria', () => {
    const one = coverage(CRITERIA, 'Đã kiểm tra order 3 món ra phiếu tổng và phiếu món, công tắc máy in bật tắt đều đúng.');
    expect(one.tooFewLines).toBe(true);
    expect(one.uncovered.map((c) => c.number)).toEqual([2]);
    const gap = coverageGap(one);
    expect(gap).toContain('(2) Công tắc bật tắt theo máy in');
    expect(gap).toContain('chỉ có 1 dòng');
    const unrelated = coverage(CRITERIA, 'Build xanh.\nTest xanh.');
    expect(unrelated.tooFewLines).toBe(false);
    expect(unrelated.uncovered).toHaveLength(2);
  });

  it('skips the check when there are no criteria', () => {
    expect(coverageGap(coverage('', 'Đã kiểm tra.'))).toBe('');
    expect(coverageGap(coverage('  \n ', ''))).toBe('');
  });

  it('refuses a delivery whose verification leaves a criterion out, and accepts it once every criterion has a line', async () => {
    const env = testEnv();
    const owner = ctxOf(env, OWNER); const agent = ctxOf(env, AGENT);
    const made = await createRequest(ctxOf(env, PARTNER), FEATURE);
    await act(owner, made.id, 'approve');
    await act(agent, made.id, 'start');
    const deliver = (verification: string) => act(agent, made.id, 'deliver', {
      solution: 'Thêm phiếu món riêng ở bếp.', result: 'Mỗi món một phiếu, có công tắc theo máy in.', verification,
    });
    const oneLine = 'Mở https://pos.example.com/settings/printers, in thử order 3 món: ra 1 phiếu tổng và 3 phiếu món.';
    await expect(deliver(oneLine)).rejects.toMatchObject({ code: 'INVALID' });
    await expect(deliver(oneLine)).rejects.toThrow(/\(2\) Có công tắc bật tắt theo máy in\. Ghi/);
    const done = await deliver(`${oneLine}\n2. Mở https://pos.example.com/settings/printers, tắt công tắc máy bếp: không in phiếu món.`);
    expect(['delivered', 'accepted']).toContain(done.status);
  });
});
