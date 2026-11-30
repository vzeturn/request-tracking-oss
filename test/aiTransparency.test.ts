import { describe, expect, it } from 'vitest';
import { app } from '../src/index';
import { runAiAuditIfDue } from '../src/services/aiAudit';
import { setSetting } from '../src/services/settings';
import { testEnv } from './d1';

const DUE = Date.parse('2026-12-01T02:00:00Z');
const HEADINGS = ['Minh bạch AI · Request Tracking', 'Phân loại rủi ro', 'AI làm gì', 'Dữ liệu AI dùng', 'Giới hạn', 'Nhận biết nội dung do AI tạo', 'Khiếu nại và xem lại', 'Đánh giá nội bộ hằng tháng'];

describe('/ai-transparency', () => {
  it('serves the page without a session with the strict headers and every section', async () => {
    const env = testEnv();
    const res = await app.request('/ai-transparency', {}, env);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/html');
    expect(res.headers.get('content-security-policy')).toContain("default-src 'none'");
    expect(res.headers.get('cache-control')).toBe('public, max-age=300');
    const html = await res.text();
    for (const h of HEADINGS) expect(html).toContain(h);
    expect(html).toContain('Whisper large-v3-turbo');
    expect(html).toContain('Cloudflare Workers AI (Whisper)');
    expect(html).toContain('Chưa có lượt đánh giá nào');
  });

  it('shows the stored audit counts', async () => {
    const env = testEnv();
    const audit = await runAiAuditIfDue(env, DUE);
    const html = await (await app.request('/ai-transparency', {}, env)).text();
    expect(html).toContain(`Tháng 2026-11: ${audit!.passed}/${audit!.passed + audit!.failed} kiểm soát đạt`);
    expect(html).toContain('<td>A3</td>');
  });

  it('escapes EMAIL_FROM', async () => {
    const env = testEnv({ EMAIL_FROM: '<script>alert(1)</script>' });
    const html = await (await app.request('/ai-transparency', {}, env)).text();
    expect(html).not.toContain('<script>');
    expect(html).toContain('&lt;script&gt;');
  });

  it('answers HEAD with 200 and no body', async () => {
    const res = await app.request('/ai-transparency', { method: 'HEAD' }, testEnv());
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('');
  });

  it('answers 200 with the unreadable variant when the stored audit is corrupt', async () => {
    const env = testEnv();
    await setSetting(env, 'ai_audit_latest', '2026-11', 'x');
    await setSetting(env, 'ai_audit:2026-11', '{not json', 'x');
    const res = await app.request('/ai-transparency', {}, env);
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('Chưa đọc được');
  });

  it('answers 200 with the unreadable variant when the read throws', async () => {
    const env = testEnv();
    (env.DB as unknown as { raw: { exec: (s: string) => void } }).raw.exec('DROP TABLE settings');
    const res = await app.request('/ai-transparency', {}, env);
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('Chưa đọc được');
  });
});
