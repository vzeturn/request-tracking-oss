import { describe, expect, it } from 'vitest';
import { createRequest, getRequest } from '../src/services/requests';
import { act } from '../src/services/workflow';
import { setSetting } from '../src/services/settings';
import { similarity, gateMode, citesOutsideEvidence } from '../src/services/deliverGate';
import { AGENT, COVERS, FEATURE, ctxOf, testEnv } from './d1';

const SOLUTION = { solution: 'Thêm tùy chọn in một phiếu cho mỗi món.', result: 'Đã chạy trên hệ thống thật.' };
const VERIFY = 'Mở https://pos.example.com/settings/printers, bật tùy chọn, in thử: ra đủ phiếu từng món.' + COVERS;
const TESTS = { command: 'pnpm vitest run test/x.test.ts', passed: 3, failed: 0 };

async function started(env = testEnv()) {
  const agent = ctxOf(env, AGENT);
  const made = await createRequest(agent, FEATURE, { ownerDirect: true });
  await act(agent, made.id, 'start');
  return { env, agent, id: made.id };
}
const kinds = async (agent: ReturnType<typeof ctxOf>, id: number) => (await getRequest(agent, id)).events.map((e) => e.kind);

describe('deliver evidence gate (RT-1352)', () => {
  it('refuses an empty report as no report when the gate is "refuse" (RT-1574)', async () => {
    const env = testEnv();
    await setSetting(env, 'deliver_test_gate', 'refuse', new Date().toISOString());
    const { agent, id } = await started(env);
    await expect(act(agent, id, 'deliver', { ...SOLUTION, verification: VERIFY })).rejects.toMatchObject({ code: 'INVALID' });
    await expect(act(agent, id, 'deliver', { ...SOLUTION, verification: VERIFY, tests: { command: 'n/a', passed: 0, failed: 0 } })).rejects.toMatchObject({ code: 'INVALID' });
  });

  it('flags a feature delivered without tests when the gate is "flag" and still delivers', async () => {
    const env = testEnv();
    await setSetting(env, 'deliver_test_gate', 'flag', new Date().toISOString());
    const { agent, id } = await started(env);
    await act(agent, id, 'deliver', { ...SOLUTION, verification: VERIFY });
    expect(await kinds(agent, id)).toContain('deliver_missing_evidence');
  });

  it('refuses it when the gate is "refuse", and accepts tests or a reason', async () => {
    const env = testEnv();
    await setSetting(env, 'deliver_test_gate', 'refuse', new Date().toISOString());
    const { agent, id } = await started(env);
    await expect(act(agent, id, 'deliver', { ...SOLUTION, verification: VERIFY })).rejects.toMatchObject({ code: 'INVALID' });
    await expect(act(agent, id, 'deliver', { ...SOLUTION, verification: VERIFY, no_tests_reason: 'short' })).rejects.toMatchObject({ code: 'INVALID' });
    const done = await act(agent, id, 'deliver', { ...SOLUTION, verification: VERIFY, no_tests_reason: 'Chỉ đổi cấu hình, không có mã chạy được.' });
    expect(done.status).toBe('accepted');
    expect(await kinds(agent, id)).toContain('deliver_no_tests_reason');
    const second = await started(env);
    expect((await act(second.agent, second.id, 'deliver', { ...SOLUTION, verification: VERIFY, tests: TESTS })).status).toBe('accepted');
    expect(await kinds(second.agent, second.id)).not.toContain('deliver_missing_evidence');
  });

  it('warns when the verification is over 80% like another delivery of the last 24h', async () => {
    const env = testEnv();
    const first = await started(env);
    await act(first.agent, first.id, 'deliver', { ...SOLUTION, verification: VERIFY, tests: TESTS });
    const second = await started(env);
    await act(second.agent, second.id, 'deliver', { ...SOLUTION, verification: VERIFY + ' Đã xong.', tests: TESTS });
    expect(await kinds(second.agent, second.id)).toContain('deliver_duplicate_verification');
    expect(await kinds(first.agent, first.id)).not.toContain('deliver_duplicate_verification');
  });

  it('does not warn on a different verification', async () => {
    const env = testEnv();
    const first = await started(env);
    await act(first.agent, first.id, 'deliver', { ...SOLUTION, verification: VERIFY, tests: TESTS });
    const second = await started(env);
    await act(second.agent, second.id, 'deliver', {
      ...SOLUTION, tests: TESTS,
      verification: 'Gọi API /orders trên máy chủ thật, nhận 200 và đúng tổng tiền.\n1. Order 3 món in ra 1 phiếu tổng và 3 phiếu món: đạt.\n2. Công tắc bật tắt theo máy in: đạt.',
    });
    expect(await kinds(second.agent, second.id)).not.toContain('deliver_duplicate_verification');
  });

  it('flags evidence kept outside the delivery that cites no RT code, PR or SHA (RT-1574)', async () => {
    expect(citesOutsideEvidence('Bằng chứng nằm ở bình luận của yêu cầu khác.')).toBe(false);
    expect(citesOutsideEvidence('Bằng chứng nằm ở RT-1451, bình luận cuối.')).toBe(true);
    expect(citesOutsideEvidence('Evidence is in commit 5f9531c.')).toBe(true);
    expect(citesOutsideEvidence('Mở trang, thấy 3 phiếu.')).toBe(true);
    const { agent, id } = await started();
    await act(agent, id, 'deliver', { ...SOLUTION, tests: TESTS, verification: VERIFY + ' Bằng chứng nằm ở bình luận của yêu cầu khác.' });
    expect(await kinds(agent, id)).toContain('deliver_uncited_evidence');
  });

  it('measures similarity and parses the mode', () => {
    expect(similarity('a b c', 'a b c')).toBe(0); // too short to compare
    expect(similarity('one two three four five six seven', 'one two three four five six seven')).toBe(1);
    expect(gateMode('')).toBe('flag');
    expect(gateMode(' Refuse ')).toBe('refuse');
    expect(gateMode('off')).toBe('off');
  });
});
