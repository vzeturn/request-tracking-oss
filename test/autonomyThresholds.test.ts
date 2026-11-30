import { describe, expect, it } from 'vitest';
import { NO_THRESHOLDS, hardOwnerText, ownerOnlyText, realDataText, parseThresholds, readThresholds, THRESHOLD_KEYS, THRESHOLDS_KEY } from '../src/services/autonomyThresholds';
import { setSetting } from '../src/services/settings';
import { testEnv } from './d1';
import { OWNER_THRESHOLDS } from './thresholdsKit';

const NOW = Date.parse('2026-11-29T08:00:00Z');
const json = (v: unknown) => JSON.stringify(v);

describe('hub autonomy thresholds (RT-1598, ADR 0167)', () => {
  it('reads the owner setting: device lines self-accept with a 7-day watch and auto-reopen', () => {
    const t = parseThresholds(OWNER_THRESHOLDS, NOW);
    expect(t.deviceLines).toEqual({ watchDays: 7, autoReopen: true });
    expect(t.until).toBe('2026-12-31T16:59:59Z');
    expect(t.values).toMatchObject({ external_messages: 'acme_partner_only', spend_cap_vnd_month: 5000000 });
    // the two development-phase keys are optional: the owner's first setting does not carry them
    expect(Object.keys(t.values).sort()).toEqual(THRESHOLD_KEYS.filter((k) => k !== 'real_data_lines' && k !== 'dev_phase_projects').sort());
  });

  it('keeps today\'s behaviour when the setting is missing, invalid, expired or names no known rule', () => {
    expect(parseThresholds('', NOW)).toEqual(NO_THRESHOLDS);
    expect(parseThresholds('{oops', NOW)).toEqual(NO_THRESHOLDS);
    expect(parseThresholds('[1,2]', NOW)).toEqual(NO_THRESHOLDS);
    expect(parseThresholds(OWNER_THRESHOLDS, Date.parse('2027-01-01T00:00:00Z'))).toEqual(NO_THRESHOLDS);
    expect(parseThresholds(json({ acceptance_device_lines: 'self_accept_with_3d_watch', until: 'not a date' }), NOW)).toEqual(NO_THRESHOLDS);
    expect(parseThresholds(json({ acceptance_device_lines: 'ask_owner' }), NOW).deviceLines).toBeNull();
    expect(parseThresholds(json({ acceptance_device_lines: 'self_accept_with_90d_watch' }), NOW).deviceLines).toBeNull();
    expect(parseThresholds(json({ acceptance_device_lines: 'self_accept_with_0d_watch' }), NOW).deviceLines).toBeNull();
    expect(parseThresholds(json({ acceptance_device_lines: 'self_accept_with_3d_watch' }), NOW).deviceLines).toEqual({ watchDays: 3, autoReopen: false });
  });

  it('reads the stored setting', async () => {
    const env = testEnv();
    expect(await readThresholds(env, NOW)).toEqual(NO_THRESHOLDS);
    await setSetting(env, THRESHOLDS_KEY, OWNER_THRESHOLDS, new Date(NOW).toISOString());
    expect((await readThresholds(env, NOW)).deviceLines).toEqual({ watchDays: 7, autoReopen: true });
  });

  it('keeps for the owner only law, real-customer money, customer personal data, legal and secrets', () => {
    for (const text of [
      'Đối chiếu hoá đơn minibar trên folio thật của khách',
      'Đúng theo Nghị định 13 về bảo vệ dữ liệu',
      'Hoàn tiền cho khách khi huỷ',
      'Xem CCCD của khách trên màn hình',
      'Ký hợp đồng với V-Hotel',
      'Thanh toán thật bằng thẻ',
      'Đổi mật khẩu sea',
      'Không in ra private key',
    ]) expect(ownerOnlyText(text), text).toBe(true);
    for (const text of [
      'Chụp ảnh PDA in phiếu món',
      'In thử hoá đơn trên máy demo',
      'Màn hình thanh toán hiện đúng tổng tiền',
      'Bảng điểm demo crawl lần sau đạt ≥19/25',
      'V-Hotel xác nhận huỷ phòng Agoda',
      'Tạo bill thử có tích điểm rồi huỷ trên PadOrder',
    ]) expect(ownerOnlyText(text), text).toBe(false);
  });

  it('reads the grounds on which the hub takes real-data lines (RT-1624)', () => {
    expect(parseThresholds(OWNER_THRESHOLDS, NOW).realData).toEqual({ maskedReads: true, demo: true, devPhase: null });
    const only = (over: Record<string, unknown>) => parseThresholds(json({ ...JSON.parse(OWNER_THRESHOLDS), ...over }), NOW).realData;
    expect(only({ prod_customer_reads: 'anything' })).toEqual({ maskedReads: false, demo: true, devPhase: null });
    expect(only({ prod_customer_reads: 'x', test_transactions: 'y' })).toBeNull();
    expect(only({ acceptance_device_lines: 'ask_owner' })).toBeNull();
    // development phase (owner 2026-11-29): complete evidence is enough, for every project or the listed ones
    expect(only({ real_data_lines: 'self_accept_when_evidence_ready' })?.devPhase).toBe('all');
    expect(only({ real_data_lines: 'self_accept_when_evidence_ready', dev_phase_projects: '*' })?.devPhase).toBe('all');
    expect(only({ real_data_lines: 'self_accept_when_evidence_ready', dev_phase_projects: 'pad-order, sea-pms' })?.devPhase).toEqual(['pad-order', 'sea-pms']);
    expect(only({ real_data_lines: 'something_else', dev_phase_projects: 'pad-order' })?.devPhase).toBeNull();
    expect(only({ real_data_lines: 'self_accept_when_evidence_ready', prod_customer_reads: 'x', test_transactions: 'y' })).toEqual({ maskedReads: false, demo: false, devPhase: 'all' });
    expect(NO_THRESHOLDS.realData).toBeNull();
  });

  it('splits real-data wording from what is always the owner\'s (RT-1624)', () => {
    for (const text of ['Đối chiếu hoá đơn minibar trên folio thật của khách', 'Hoàn tiền cho khách khi huỷ', 'Báo cáo đọc đúng dữ liệu khách']) {
      expect(realDataText(text), text).toBe(true);
      expect(hardOwnerText(text), text).toBe(false);
    }
    for (const text of ['Xem CCCD của khách thật', 'Hoàn tiền vào thẻ tín dụng', 'Ký hợp đồng về dữ liệu khách', 'Dữ liệu cá nhân của khách thật', 'Đổi mật khẩu sea']) {
      expect(hardOwnerText(text), text).toBe(true);
      expect(realDataText(text), text).toBe(false);
    }
  });
});
