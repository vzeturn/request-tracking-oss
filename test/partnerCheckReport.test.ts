import { describe, expect, it } from 'vitest';
import { classifyPartnerCheck, partnerCheckReport } from '../src/services/partnerCheckReport';
import { oneTap, reminderText } from '../src/services/waitReminder';
import { upsertVerifier } from '../src/services/verifiers';
import { AGENT, OWNER, PARTNER, ctxOf, testEnv } from './d1';

describe('partner_check report (RT-1048 M4)', () => {
  it('classifies wording into the eight groups, 0 when unknown', () => {
    expect(classifyPartnerCheck('Kiểm tra email gửi đến hộp thư')).toBe(3);
    expect(classifyPartnerCheck('Đăng nhập Cloudflare Access bằng MFA')).toBe(8);
    expect(classifyPartnerCheck('Hóa đơn điện tử lên cổng VNPT')).toBe(7);
    expect(classifyPartnerCheck('Đối soát số liệu với SEA cũ')).toBe(5);
    expect(classifyPartnerCheck('So sánh kết quả so với SEA', ['sea'])).toBe(5);
    expect(classifyPartnerCheck('So sánh kết quả so với SEA')).toBe(0);
    expect(classifyPartnerCheck('Xem giao diện màn hình mới')).toBe(6);
    expect(classifyPartnerCheck('Hãy xem giúp')).toBe(0);
  });

  it('counts delivered checks in the window and marks groups with a verifier auto-checkable', async () => {
    const env = testEnv();
    await env.DB.prepare("INSERT OR IGNORE INTO projects (id, name, org, description, repo_path, active, created_at) VALUES ('pad-order', 'PDA', 'sr', '', '', 1, '2026-01-01T00:00:00Z')").run();
    const owner = ctxOf(env, OWNER);
    await upsertVerifier(owner, { partner_group: 3, name: 'inbox', project: 'pad-order', invocation: 'http', target: 'https://p.example.com/m', evidence_kinds: ['log'] });
    const now = Date.parse('2026-11-24T00:00:00Z');
    const ins = (n: number, text: string, at: string) => env.DB.prepare(
      "INSERT INTO requests (id, project_id, type, title, description, priority, requester_email, requester_name, status, partner_check, delivered_at, created_at, updated_at) VALUES (?, 'pad-order', 'feature', 't', 'd', 'normal', 'a@b.c', 'A', 'delivered', ?, ?, ?, ?)",
    ).bind(n, text, at, at, at).run();
    await ins(9001, 'Kiểm tra email đến hộp thư', '2026-11-20T00:00:00Z');
    await ins(9002, 'Xem giao diện màn hình', '2026-11-21T00:00:00Z');
    await ins(9003, 'Kiểm tra email cũ', '2026-09-01T00:00:00Z');
    const report = await partnerCheckReport(owner, 30, now);
    expect(report.total).toBe(2);
    expect(report.groups.find((g) => g.group === 3)).toMatchObject({ count: 1, verifiers: 1, auto_checkable: true });
    expect(report.groups.find((g) => g.group === 6)).toMatchObject({ count: 1, auto_checkable: false });
    expect(report.auto_checkable_total).toBe(1);
    await expect(partnerCheckReport(ctxOf(env, PARTNER))).rejects.toThrow();
    expect((await partnerCheckReport(ctxOf(env, AGENT))).days).toBe(30);
  });

  it('adds a one-tap line to the reminder only when the wait has options', () => {
    expect(oneTap('')).toBe('');
    expect(oneTap('not json')).toBe('');
    expect(oneTap(JSON.stringify(['Duyệt', 'Chưa']))).toContain('1) Duyệt; 2) Chưa');
    expect(reminderText({ status: 'in_progress', waiting_note: 'Cần chọn', waiting_options: '["A","B"]' }, 25 * 3_600_000)).toContain('Trả lời một chạm');
    expect(reminderText({ status: 'in_progress', waiting_note: 'Cần chọn' }, 25 * 3_600_000)).not.toContain('một chạm');
  });
});
