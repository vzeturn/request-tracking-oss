import { describe, expect, it } from 'vitest';
import { accessAsk, isAccessTopic, parseOptionsInput, parseRisk, tierOf, validateAsk } from '../src/services/decisionAsk';

const ask = (overrides: { question?: string; why?: string; options?: unknown } = {}) => validateAsk({
  question: overrides.question ?? 'Cấp quyền ghi repo cho trợ lý AI?',
  header: 'Cấp quyền',
  options: (overrides.options ?? [
    { label: 'Cấp cho cả tổ chức', description: 'Một lần cho mọi dự án.', risk: 'medium', recommended: true },
    { label: 'Không cấp', description: 'Bỏ phần này.', risk: 'low', recommended: false },
  ]) as never,
  multiSelect: false,
  analysis: { need: 'quyền ghi repo', why: overrides.why ?? 'git push trả 403', impactIfNo: 'RT-0001 dừng ở bước push.' },
});

describe('DecisionAsk model (RT-0864)', () => {
  it('keeps plain string options working: the first one is the proposal, risk Vừa', () => {
    const options = parseOptionsInput(['Duyệt deploy', 'Chưa deploy']);
    expect(options).toEqual([
      { label: 'Duyệt deploy', description: '', risk: 'medium', recommended: true },
      { label: 'Chưa deploy', description: '', risk: 'medium', recommended: false },
    ]);
    expect(parseOptionsInput(undefined)).toBeNull();
  });

  it('moves the recommended option first, reads Vietnamese risks and drops a typed "(Đề xuất)"', () => {
    const options = parseOptionsInput([
      { label: 'Không cấp', risk: 'Thấp' },
      { label: 'Cấp cả tổ chức (Đề xuất)', description: 'Một lần.', risk: 'Cao', recommended: true, value: 'grant_org' },
      { label: 'Chỉ dự án này', risk: 'vừa' },
    ]);
    expect(options?.map((o) => [o.label, o.risk, o.recommended, o.value])).toEqual([
      ['Cấp cả tổ chức', 'high', true, 'grant_org'],
      ['Không cấp', 'low', false, undefined],
      ['Chỉ dự án này', 'medium', false, undefined],
    ]);
    expect(parseRisk('Thấp')).toBe('low');
    expect(parseRisk('cao')).toBe('high');
    expect(parseRisk('extreme')).toBeNull();
  });

  it('refuses invalid options and an incomplete analysis', () => {
    expect(() => parseOptionsInput(['Một'])).toThrow(/Phương án/);
    expect(() => parseOptionsInput(['a', 'b', 'c', 'd', 'e'])).toThrow(/Phương án/);
    expect(() => parseOptionsInput(['Trùng', 'Trùng'])).toThrow(/Phương án/);
    expect(() => parseOptionsInput(['x'.repeat(81), 'y'])).toThrow(/Phương án/);
    expect(() => parseOptionsInput([{ label: 'A', recommended: true }, { label: 'B', recommended: true }])).toThrow(/đề xuất/);
    expect(() => parseOptionsInput([{ label: 'A', risk: 'cực cao' }, { label: 'B' }])).toThrow(/rủi ro/);
    expect(() => validateAsk({ ...ask(), analysis: { need: 'x', why: '', impactIfNo: 'y' } })).toThrow(/phân tích/);
    expect(() => validateAsk({ ...ask(), question: 'a?' })).toThrow(/Câu hỏi/);
  });

  it('offers org-wide (Đề xuất) / this project / refuse for an access ask; the owner gets the narrow grant first and risks one step higher', () => {
    const hub = accessAsk({ requestId: 12, missing: ['quyền ghi repo'], why: 'push 403', projectId: 'pad-order', ownerTier: false });
    expect(hub.options.map((o) => [o.label, o.risk, o.recommended, o.value])).toEqual([
      ['Cấp cho cả tổ chức', 'medium', true, 'grant_org'],
      ['Chỉ dự án pad-order', 'low', false, 'grant_project'],
      ['Không cấp', 'medium', false, 'refuse'],
    ]);
    expect(hub.analysis).toEqual({ need: 'quyền ghi repo', why: 'push 403', impactIfNo: 'RT-0012 dừng ở phần cần quyền này; AI chỉ làm được phần còn lại.' });
    const owner = accessAsk({ requestId: 12, missing: ['quyền ghi repo'], why: 'push 403', projectId: 'pad-order', ownerTier: true });
    expect(owner.options.map((o) => [o.value, o.risk, o.recommended])).toEqual([['grant_project', 'medium', true], ['grant_org', 'high', false], ['refuse', 'medium', false]]);
  });

  it('tells an access question from any other owner question', () => {
    expect(isAccessTopic('Cần quyền admin GitHub org để bật branch protection')).toBe(true);
    expect(isAccessTopic('Need write ACCESS to the Fly app')).toBe(true);
    expect(isAccessTopic('Deploy bản này lên production bây giờ?')).toBe(false);
  });
});

describe('tiering: the AI hub decides within its autonomy, the owner only what is kept for them (RT-0864)', () => {
  it('lets the hub take a plain permission grant', () => {
    expect(tierOf(ask(), 'quyền ghi repo', false)).toEqual({ tier: 'hub', reason: 'trong quyền tự quyết của AI hub, rủi ro vừa' });
  });

  it.each([
    ['new money spend', 'cần nâng gói trả phí GitHub Team'],
    ['legal act in the owner\'s name', 'ký hợp đồng nhân danh chủ dự án'],
    ['irreversible customer data', 'xoá dữ liệu khách không có bản sao lưu'],
    ['sea SQL password', 'đổi mật khẩu login sea trên SQL Server'],
    ['printing a secret', 'in bí mật ra log để kiểm tra'],
  ])('keeps %s for the owner', (_, why) => {
    const decided = tierOf(ask({ why }), why, false);
    expect(decided.tier).toBe('owner');
    expect(decided.reason).toContain('chủ dự án');
  });

  it('sends everything to the owner while autonomy is paused, and never lets the hub claim a person did something', () => {
    expect(tierOf(ask(), '', true)).toMatchObject({ tier: 'owner' });
    expect(tierOf(ask({ options: ['Đã cấp, làm tiếp', 'Bỏ phần này'] }), '', false)).toMatchObject({ tier: 'owner', reason: 'phương án đề xuất cần người thật làm trước' });
  });
});
