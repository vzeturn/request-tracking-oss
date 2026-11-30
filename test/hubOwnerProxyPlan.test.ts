import { describe, expect, it } from 'vitest';
import { SELF_ACCEPT_OPTIONS, partnerText, planSelfAccept, questionText, type PlanLine } from '../src/services/selfAcceptPlan';
import { hardStopOf, planWait } from '../src/services/waitingOwnerPlan';

// RT-1598 (ADR 0167): under the owner's acceptance threshold the hub stands in for the owner on device, owner-only and
// third-party lines (self-accept + post-release watch), sends partner-only lines to the partner, keeps the hard stops.

const line = (over: Partial<PlanLine>): PlanLine => ({ line: 1, criterion: 'Có công tắc', needed: 'Ảnh', status: 'needs_evidence', provider: 'team', ...over });
const base = { lines: [], partnerCheck: '', evidenceReady: true, hasVerdict: true, ownerMode: true, extra: [] };
const plan = (over: Partial<Parameters<typeof planSelfAccept>[0]>) => planSelfAccept({ ...base, ...over });
const PARTNER_FILED = { watchDays: 7, partnerFiled: true };
const OWNER_FILED = { watchDays: 7, partnerFiled: false };
const proxied = (over: Partial<Parameters<typeof planSelfAccept>[0]>) => plan({ proxy: PARTNER_FILED, ...over });
const SITE = 'In thử trên máy in tại quán';

describe('the self-accept plan under the owner\'s thresholds', () => {
  it('takes a device or on-site line with the evidence at hand and a 7-day watch', () => {
    const p = proxied({ lines: [line({ criterion: SITE }), line({ line: 2 })] });
    expect(p).toMatchObject({ action: 'accept_watch', watchDays: 7, auto: [{ line: 2 }], human: [], watch: [{ line: 1, why: 'site' }] });
  });

  it('takes a line only the owner (or, on owner-filed work, a third party) can give', () => {
    expect(proxied({ lines: [line({ provider: 'owner' })] })).toMatchObject({ action: 'accept_watch', watch: [{ why: 'owner' }] });
    expect(plan({ proxy: OWNER_FILED, lines: [line({ provider: 'partner', criterion: 'V-Hotel xác nhận huỷ phòng Agoda' })] }))
      .toMatchObject({ action: 'accept_watch', watch: [{ why: 'partner' }] });
  });

  it('sends what only the filing partner can give to that partner, never to the owner', () => {
    expect(proxied({ lines: [line({ provider: 'partner' })] })).toMatchObject({ action: 'to_partner', human: [{ why: 'partner' }], watchDays: 0 });
    expect(proxied({ partnerCheck: 'Anh An xác nhận đúng quy trình lễ tân' })).toMatchObject({ action: 'to_partner', partner: 'partner' });
    // the partner's own on-site check is a device line: the hub takes it
    expect(proxied({ partnerCheck: 'Anh An in thử ở bếp tại quán' })).toMatchObject({ action: 'accept_watch', partner: 'watch' });
    expect(plan({ proxy: OWNER_FILED, partnerCheck: 'Anh An xác nhận đúng quy trình lễ tân' })).toMatchObject({ action: 'accept_watch', partner: 'watch' });
  });

  it('keeps law, real-customer money and customer data for the owner, and what is not met or not proven for the team', () => {
    expect(proxied({ lines: [line({ criterion: 'Đối chiếu hoá đơn minibar trên folio thật của khách' })] }))
      .toMatchObject({ action: 'ask_owner', human: [{ why: 'sensitive' }] });
    expect(proxied({ partnerCheck: 'Anh An đối chiếu CCCD của khách' }).partner).toBe('sensitive');
    // a demo bill is not money: under the thresholds it is a team check
    expect(proxied({ lines: [line({ criterion: 'In thử hoá đơn trên máy demo' })] }).action).toBe('accept');
    expect(proxied({ lines: [line({ status: 'not_met', criterion: SITE })] })).toMatchObject({ action: 'ask_owner', human: [{ why: 'not_met' }] });
    expect(proxied({ lines: [line({ criterion: SITE })], evidenceReady: false })).toMatchObject({ action: 'ask_owner', human: [{ why: 'evidence' }] });
    expect(proxied({ partnerCheck: 'Anh An in thử ở bếp tại quán', evidenceReady: false })).toMatchObject({ action: 'ask_owner', partner: 'evidence' });
    // a partner-only line never hides a question that is still the owner's
    expect(proxied({ lines: [line({ provider: 'partner' }), line({ line: 2, criterion: 'Hoàn tiền cho khách' })] }).action).toBe('ask_owner');
    expect(proxied({ lines: [line({ criterion: SITE })], extra: ['Bên yêu cầu đã phản hồi sau bàn giao'] }).action).toBe('ask_owner');
  });

  it('takes a real-data line only on a ground of the hub\'s own, never law, cards, identity papers or secrets (RT-1624)', () => {
    const FOLIO = 'Đối chiếu hoá đơn minibar trên folio thật của khách';
    const withRead = { ...PARTNER_FILED, realData: 'masked_read' as const };
    expect(proxied({ proxy: withRead, lines: [line({ criterion: FOLIO })] }))
      .toMatchObject({ action: 'accept_watch', watch: [{ why: 'real_data' }], human: [], watchDays: 7 });
    expect(proxied({ proxy: { ...OWNER_FILED, realData: 'demo' }, lines: [line({ criterion: 'Hoàn tiền đúng cho khách khi huỷ', provider: 'partner' })] }).action).toBe('accept_watch');
    expect(proxied({ proxy: { ...PARTNER_FILED, realData: 'dev_phase' }, lines: [line({ criterion: FOLIO })] }).action).toBe('accept_watch');
    expect(proxied({ proxy: withRead, partnerCheck: 'Đối chiếu dữ liệu khách trên báo cáo' }).partner).toBe('watch');
    // no ground of its own, not met, or evidence not complete: not the hub's
    expect(proxied({ proxy: { ...PARTNER_FILED, realData: null }, lines: [line({ criterion: FOLIO })] })).toMatchObject({ action: 'ask_owner', human: [{ why: 'sensitive' }] });
    expect(proxied({ proxy: withRead, lines: [line({ criterion: FOLIO, status: 'not_met' })] })).toMatchObject({ action: 'ask_owner', human: [{ why: 'not_met' }] });
    expect(proxied({ proxy: { ...PARTNER_FILED, realData: 'dev_phase' }, lines: [line({ criterion: FOLIO })], evidenceReady: false })).toMatchObject({ action: 'ask_owner', human: [{ why: 'evidence' }] });
    // the hard stops stay the owner's whatever the hub read
    for (const criterion of ['Xem CCCD của khách thật trên màn hình', 'Hoàn tiền thật vào thẻ tín dụng của khách', 'Đúng Nghị định về bảo vệ dữ liệu khách', 'Thanh toán thật cho khách thật', 'Dữ liệu khách không lộ private key']) {
      expect(proxied({ proxy: { ...PARTNER_FILED, realData: 'dev_phase' }, lines: [line({ criterion })] }), criterion).toMatchObject({ action: 'ask_owner', human: [{ why: 'sensitive' }] });
    }
    expect(proxied({ proxy: withRead, partnerCheck: 'Anh An đối chiếu CCCD của khách' }).partner).toBe('sensitive');
    // without the threshold nothing changes
    expect(plan({ lines: [line({ criterion: FOLIO })] }).human[0]?.why).toBe('sensitive');
  });

  it('behaves as before without the threshold or once owner mode ended', () => {
    expect(plan({ lines: [line({ criterion: SITE })] })).toMatchObject({ action: 'ask_owner', human: [{ why: 'site' }], watch: [], watchDays: 0 });
    expect(plan({ lines: [line({ criterion: 'In thử hoá đơn trên máy demo' })] }).human[0]?.why).toBe('sensitive');
    expect(plan({ proxy: PARTNER_FILED, ownerMode: false, lines: [line({ criterion: SITE })] })).toMatchObject({ action: 'ask_owner', human: [{ why: 'site' }] });
    expect(plan({ proxy: PARTNER_FILED, ownerMode: false, lines: [line({})] })).toMatchObject({ action: 'ask_owner', human: [{ why: 'owner_mode' }] });
  });

  it('writes the partner note and keeps the owner question to what is left', () => {
    const toPartner = proxied({ lines: [line({ provider: 'partner', criterion: 'Lễ tân xác nhận đúng quy trình' }), line({ line: 2 })], partnerCheck: 'Anh An xác nhận' });
    const note = partnerText(toPartner, 'Anh An xác nhận', 'Bằng chứng: đủ 5/5');
    expect(note).toContain('Dòng 1 "Lễ tân xác nhận đúng quy trình"');
    expect(note).toContain('Phần kiểm tra của bên gửi: Anh An xác nhận');
    expect(note).toContain('AI hub tự kiểm được 1 dòng khác');
    const asked = proxied({ lines: [line({ status: 'not_met' }), line({ line: 2, criterion: SITE })] });
    const question = questionText(asked, 'Bằng chứng: đủ 5/5');
    expect(question).toContain('Dòng 1');
    expect(question).not.toContain(`Dòng 2 "${SITE}"`);
    expect(question).toContain('AI hub nhận 1 phần thiết bị/dữ liệu thật');
  });
});

describe('the waiting-owner plan under the owner\'s thresholds', () => {
  const oldQuestion = questionText(plan({ lines: [line({ criterion: SITE })] }), 'Bằng chứng: đủ 5/5');
  const wait = (note: string, proxy: boolean) => planWait({ status: 'delivered', note, options: [...SELF_ACCEPT_OPTIONS], ownerHold: false, proxy });

  it('lets the self-accept replan an old device-line question instead of keeping it for the owner', () => {
    expect(wait(oldQuestion, false)).toMatchObject({ kind: 'stop', stop: 'physical' });
    expect(wait(oldQuestion, true)).toMatchObject({ kind: 'defer' });
    const partnerOnly = questionText(plan({ lines: [line({ provider: 'partner' })] }), '');
    expect(wait(partnerOnly, true)).toMatchObject({ kind: 'defer' });
  });

  it('still keeps the hard stops and sends team gaps back to the team', () => {
    const sensitive = questionText(proxied({ lines: [line({ criterion: 'Đối chiếu hoá đơn minibar trên folio thật của khách' })] }), '');
    expect(wait(sensitive, true)).toMatchObject({ kind: 'stop' });
    const notMet = questionText(proxied({ lines: [line({ status: 'not_met' }), line({ line: 2, criterion: SITE })] }), '');
    expect(wait(notMet, true)).toMatchObject({ kind: 'choose', index: 1 });
    expect(planWait({ status: 'delivered', note: oldQuestion, options: [...SELF_ACCEPT_OPTIONS], ownerHold: true, proxy: true })).toMatchObject({ kind: 'stop', stop: 'owner_hold' });
  });

  it('drops the on-site stop only for acceptance questions, never for a session\'s own question', () => {
    expect(hardStopOf('Cần người tại quán cắm lại máy in', false, true)).toBeNull();
    expect(hardStopOf('Cần người tại quán cắm lại máy in', false)).toBe('physical');
    const generic = planWait({ status: 'in_progress', note: 'Cần người tại quán cắm lại máy in.', options: ['Bỏ qua bước in', 'Đợi'], ownerHold: false, proxy: true });
    expect(generic).toMatchObject({ kind: 'stop', stop: 'physical' });
  });
});
