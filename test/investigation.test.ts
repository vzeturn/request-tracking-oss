import { describe, expect, it } from 'vitest';
import { parseEta, reportInvestigation } from '../src/services/investigation';
import { createRequest, getRequest } from '../src/services/requests';
import { act } from '../src/services/workflow';
import type { Actor, Env } from '../src/env';
import type { Ctx } from '../src/services/context';
import { AGENT, FEATURE, OWNER, PARTNER, testEnv } from './d1';

interface Sent { to: string; subject: string; text: string }

function mailEnv() {
  const sent: Sent[] = [];
  const env = testEnv({
    EMAIL: { send: async (message: Sent) => { sent.push(message); } } as unknown as Env['EMAIL'], EMAIL_FROM: 'rt@rt.test',
  });
  (env.DB as unknown as { raw: { exec: (sql: string) => void } }).raw.exec(
    `INSERT INTO users (email, name, org, role, active, created_at) VALUES ('an@acme.example', 'An', 'acme', 'partner', 1, '2026-11-01T00:00:00.000Z')`,
  );
  const pending: Promise<unknown>[] = [];
  const as = (actor: Actor): Ctx => ({ env, actor, defer: (work) => { pending.push(work); } });
  const settle = async () => { await Promise.all(pending.splice(0)); };
  return { sent, as, settle };
}

const BUG = {
  ...FEATURE, type: 'bug', severity: 'critical', title: 'Không in được hoá đơn ở quầy',
  current_behavior: 'Bấm in thì báo lỗi.', steps_to_reproduce: 'Mở bàn, bấm thanh toán, bấm in.', environment: 'Quầy chi nhánh 1',
};

const inHours = (h: number): string => new Date(Date.now() + h * 3_600_000).toISOString();

describe('investigation updates', () => {
  it('records the findings, plans the ETA and tells the requester what to pass on to their customer', async () => {
    const { sent, as, settle } = mailEnv();
    const made = await createRequest(as(PARTNER), BUG);
    await act(as(OWNER), made.id, 'approve', {});
    await act(as(AGENT), made.id, 'start', {});
    await settle();
    sent.length = 0;

    const eta = inHours(4);
    const next = await reportInvestigation(as(AGENT), made.id, {
      stage: 'identified', findings: 'Máy in mất kết nối sau bản cập nhật driver.', impact: 'Quầy chi nhánh 1.',
      workaround: 'In từ máy quầy bên cạnh.', customer_message: 'Chúng tôi đã tìm ra nguyên nhân và sẽ khắc phục trong chiều nay.', eta,
    });
    await settle();
    expect(next.investigations).toHaveLength(1);
    expect(next.investigations[0]).toMatchObject({ stage: 'identified', eta, author: AGENT.name });
    expect(next.planned_date).not.toBeNull();
    expect(next.planned_by).toBe('manual');
    expect(next.events.some((e) => e.kind === 'investigation')).toBe(true);
    expect(sent).toHaveLength(0);

    await reportInvestigation(as(AGENT), made.id, { stage: 'fixing', findings: 'Đang cài lại driver.', customer_message: 'Đang khắc phục.', eta: inHours(2) });
    const seen = await getRequest(as(PARTNER), made.id);
    expect(seen.investigations.map((u) => u.stage)).toEqual(['fixing', 'identified']);
  });

  it('refuses partners, closed requests, missing fields and an ETA in the past', async () => {
    const { as } = mailEnv();
    const made = await createRequest(as(PARTNER), BUG);
    const good = { stage: 'investigating', findings: 'Đang xem nhật ký.', customer_message: 'Đang kiểm tra.', eta: inHours(1) };
    await expect(reportInvestigation(as(PARTNER), made.id, good)).rejects.toMatchObject({ status: 403 });
    await expect(reportInvestigation(as(OWNER), made.id, good)).rejects.toMatchObject({ status: 409 });
    await act(as(OWNER), made.id, 'approve', {});
    await expect(reportInvestigation(as(OWNER), made.id, { ...good, stage: 'done' })).rejects.toMatchObject({ status: 400 });
    await expect(reportInvestigation(as(OWNER), made.id, { ...good, customer_message: '' })).rejects.toMatchObject({ status: 400 });
    await expect(reportInvestigation(as(OWNER), made.id, { ...good, eta: inHours(-2) })).rejects.toMatchObject({ status: 400 });
    expect((await reportInvestigation(as(OWNER), made.id, good)).investigations).toHaveLength(1);
  });

  it('reads an ETA with an offset and refuses nonsense or one beyond the horizon', () => {
    const now = Date.parse('2026-11-18T08:00:00Z');
    expect(parseEta('2026-11-18T17:00:00+07:00', now)).toBe('2026-11-18T10:00:00.000Z');
    expect(() => parseEta('chiều nay', now)).toThrow();
    expect(() => parseEta('2027-06-01T00:00:00Z', now)).toThrow();
  });
});
