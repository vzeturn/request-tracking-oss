import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { OpsClient, OpsResponse } from '../src/ai/opsAgent';
import type { Env } from '../src/env';
import { sweepRequestValues } from '../src/services/valueModel';
import {
  acceptNarrative, figureRows, gatherFigures, listWeeklyReports, maskPii, recentValues, reportWeek, runWeeklyReport,
} from '../src/services/weeklyReport';
import { OWNER, PARTNER, ctxOf, testEnv } from './d1';

/** RT-0524 (V2, V3): the weekly report writes and sends itself once per ISO week, numbers from code, no personal data. */

// Monday 2026-11-23 09:00 Vietnam time: the report covers W47 (2026-11-16 .. 2026-11-23, Vietnam time).
const NOW = Date.parse('2026-11-23T02:00:00Z');
const IN_WEEK = '2026-11-18T03:00:00.000Z';

function fakeClient(narrative: string): OpsClient & { calls: number } {
  const client = {
    calls: 0,
    beta: { messages: { create: async () => {
      client.calls += 1;
      return {
        stop_reason: 'end_turn', usage: { input_tokens: 900, output_tokens: 150 },
        content: [{ type: 'text', text: JSON.stringify({ narrative }) }],
      } as unknown as OpsResponse;
    } } },
  };
  return client as OpsClient & { calls: number };
}

interface Mail { to: string; subject: string; text: string; html: string }
function mailEnv(overrides: Partial<Env> = {}) {
  const sent: Mail[] = [];
  const env = testEnv({ EMAIL: { send: async (m: Mail) => { sent.push(m); } }, EMAIL_FROM: 'rt@hubsite.example', ...overrides } as never);
  return { env, sent };
}

async function seed(env: Env) {
  const raw = (env.DB as unknown as { raw: { exec: (sql: string) => void } }).raw;
  raw.exec(`INSERT INTO users (email, name, role, org, active, created_at) VALUES
    ('an@acme.example', 'An', 'partner', 'acme', 1, '2026-11-01T00:00:00.000Z'),
    ('cu@sr.vn', 'Cu', 'partner', 'sr', 1, '2026-11-01T00:00:00.000Z')`);
  const insert = (id: number, project: string, title: string, type: string, priority: string, status: string, closed: string | null, tenant = '') =>
    raw.exec(`INSERT INTO requests (id, project_id, type, title, priority, severity, description, status, requester_email, requester_name,
      estimate_hours, created_at, updated_at, delivered_at, closed_at, tenant_name)
      VALUES (${id}, '${project}', '${type}', '${title}', '${priority}', NULL, 'Mô tả riêng tư của khách hàng', '${status}', 'khach@hotel.vn', 'Nguyễn Văn Khách',
      4, '2026-11-17T12:00:00.000Z', '${closed ?? IN_WEEK}', ${closed ? `'${closed}'` : 'NULL'}, ${closed ? `'${closed}'` : 'NULL'}, '${tenant}')`);
  insert(1, 'pad-order', 'Lỗi in hoá đơn, gọi 0912 345 678 hoặc khach@hotel.vn', 'bug', 'urgent', 'accepted', IN_WEEK);
  insert(2, 'pad-order', 'Báo cáo doanh thu cho Khách Sạn Hoa Mai', 'report', 'normal', 'accepted', IN_WEEK, 'Khách Sạn Hoa Mai');
  insert(3, 'site-backup', 'Sao lưu nội bộ', 'feature', 'normal', 'accepted', IN_WEEK);
  insert(4, 'pad-order', 'Đã huỷ', 'feature', 'normal', 'cancelled', IN_WEEK);
  insert(5, 'pad-order', 'Còn mở', 'feature', 'normal', 'in_progress', null);
  insert(6, 'pad-order', 'Tuần trước', 'feature', 'normal', 'accepted', '2026-11-10T00:00:00.000Z');
  raw.exec(`INSERT INTO events (request_id, actor, actor_kind, kind, detail, created_at) VALUES
    (1, 'AI', 'agent', 'action:deliver', 'Đang xử lý → Đã bàn giao, chờ nghiệm thu', '2026-11-18T01:00:00.000Z'),
    (1, 'An', 'partner', 'action:reopen', 'Đã bàn giao, chờ nghiệm thu → Chờ duyệt', '2026-11-18T02:00:00.000Z'),
    (1, 'AI', 'agent', 'action:deliver', 'Đang xử lý → Đã bàn giao, chờ nghiệm thu', '2026-11-18T02:30:00.000Z'),
    (1, 'An', 'partner', 'action:accept', 'Đã bàn giao, chờ nghiệm thu → Hoàn tất', '${IN_WEEK}'),
    (2, 'AI', 'agent', 'action:deliver', 'Đang xử lý → Hoàn tất (đã tự kiểm tra)', '${IN_WEEK}'),
    (3, 'AI', 'agent', 'action:deliver', 'Đang xử lý → Hoàn tất (đã tự kiểm tra)', '${IN_WEEK}')`);
  raw.exec(`INSERT INTO work_logs (project_id, request_id, kind, description, hours, amount_vnd, month, created_by, created_at) VALUES
    ('pad-order', 1, 'labor', 'Sửa lỗi', 2, 1000000, '2026-11', 'agent:imac', '${IN_WEEK}'),
    ('pad-order', 1, 'ai', 'AI', NULL, 50000, '2026-11', 'agent:imac', '${IN_WEEK}'),
    ('site-backup', 3, 'labor', 'Sao lưu', 1, 500000, '2026-11', 'agent:imac', '${IN_WEEK}'),
    ('pad-order', 6, 'labor', 'Tuần trước', 1, 700000, '2026-11', 'agent:imac', '2026-11-10T00:00:00.000Z')`);
  await sweepRequestValues(env, NOW);
}

describe('weekly report', () => {
  it('masks e-mails and phone numbers', () => {
    expect(maskPii('Gọi 0912 345 678, +84 912.345.678 hoặc khach@hotel.vn về RT-0524')).toBe('Gọi [sđt], [sđt] hoặc [email] về RT-0524');
    expect(maskPii('Mã 123456789012')).toBe('Mã [số]');
  });

  it('names the previous ISO week and is due from Monday 08:00 Vietnam time', () => {
    expect(reportWeek(NOW)).toMatchObject({ label: '2026-W47', from: '2026-11-15T17:00:00.000Z', to: '2026-11-22T17:00:00.000Z', due: true });
    expect(reportWeek(Date.parse('2026-11-23T00:30:00Z')).due).toBe(false);
  });

  it('accepts a narrative only when it carries no number and no address', () => {
    expect(acceptNarrative('Tuần này hub tự làm phần lớn việc, tỉ lệ mở lại thấp.')).toBe('Tuần này hub tự làm phần lớn việc, tỉ lệ mở lại thấp.');
    expect(acceptNarrative('Tuần này tiết kiệm 42 giờ.')).toBeNull();
    expect(acceptNarrative('Liên hệ an@acme.example.')).toBeNull();
    expect(acceptNarrative('')).toBeNull();
  });

  it('gathers cost, value and reopen rate from stored data, scoped to an organisation', async () => {
    const { env } = mailEnv();
    await seed(env);
    const week = reportWeek(NOW);
    const all = await gatherFigures(env, week, null);
    expect(all.closed).toBe(4);
    expect(all.accepted).toBe(3);
    expect(all.cost.logged_vnd).toBe(1_500_000);
    expect(all.cost.ai_logged_vnd).toBe(50_000);
    expect(all.autonomy.closed).toBe(3);
    expect(all.autonomy.reopened).toBe(1);
    expect(all.autonomy.reopen_rate).toBeCloseTo(1 / 3, 3);
    // Urgent bug, reopened once: 0.75 incident and 0.75 × 10M = 7.5M protected.
    expect(all.value.incidents_avoided).toBe(0.75);
    expect(all.value.revenue_protected_vnd).toBe(7_500_000);
    expect(all.top[0]!.code).toBe('RT-0001');

    const acme = await gatherFigures(env, week, 'acme');
    expect(acme.closed).toBe(3);
    expect(acme.cost.logged_vnd).toBe(1_000_000);
    expect(acme.cost.ai_usage_usd).toBeNull();
    // Another organisation's request never shows up.
    expect(acme.top.map((t) => t.code)).not.toContain('RT-0003');
  });

  it('docs/METRICS.md value SQL reproduces the report totals', async () => {
    const { env } = mailEnv();
    await seed(env);
    const week = reportWeek(NOW);
    const doc = readFileSync(new URL('../docs/METRICS.md', import.meta.url), 'utf8');
    const sql = /```sqlite\n([\s\S]*?)```/.exec(doc)![1]!.replaceAll(':from', `'${week.from}'`).replaceAll(':to', `'${week.to}'`);
    const row = await env.DB.prepare(sql).first<{ closed: number; hours: number; incidents: number; revenue_vnd: number }>();
    const f = await gatherFigures(env, week, null);
    expect(row).toMatchObject({ closed: f.closed, revenue_vnd: f.value.revenue_protected_vnd });
    expect(row!.hours).toBeCloseTo(f.value.hours_saved, 2);
    expect(row!.incidents).toBeCloseTo(f.value.incidents_avoided, 2);
  });

  it('never carries personal data: titles are masked, tenant and requester names cut, no description', async () => {
    const { env } = mailEnv();
    await seed(env);
    const figures = await gatherFigures(env, reportWeek(NOW), null);
    const text = JSON.stringify(figures) + figureRows(figures).map((r) => r.join(' ')).join('\n');
    for (const secret of ['0912 345 678', 'khach@hotel.vn', 'Khách Sạn Hoa Mai', 'Nguyễn Văn Khách', 'Mô tả riêng tư']) expect(text).not.toContain(secret);
    expect(text).toContain('[sđt]');
    expect(text).toContain('[email]');
  });

  it('writes and sends the owner and partner reports once per week, AI writing only the narrative', async () => {
    const { env, sent } = mailEnv({ OWNER_EMAILS: 'owner@example.com' } as never);
    await seed(env);
    const client = fakeClient('Tuần này hub tự xử lý phần lớn việc và giữ tỉ lệ mở lại ở mức thấp.');
    const first = await runWeeklyReport(env, NOW, client);
    expect(first).toMatchObject({ week: '2026-W47', built: 3, sent: 3 });
    expect(client.calls).toBe(3);
    // Owner by e-mail, one partner of acme, one of sr.
    expect(sent.map((m) => m.to).sort()).toEqual(['an@acme.example', 'cu@sr.vn', 'owner@example.com']);
    const acmeMail = sent.find((m) => m.to === 'an@acme.example')!;
    expect(acmeMail.subject).toContain('2026-W47');
    expect(acmeMail.text).toContain('Tỉ lệ mở lại');
    expect(acmeMail.text).toContain('Doanh thu bảo vệ');
    expect(acmeMail.text).toContain('Tuần này hub tự xử lý');
    expect(acmeMail.text).not.toContain('Sao lưu nội bộ');
    // sr is not the billed organisation: its partner gets no cost figure.
    expect(sent.find((m) => m.to === 'cu@sr.vn')!.text).toContain('Chi phí: không hiển thị');
    const usage = await env.DB.prepare("SELECT COUNT(*) AS n FROM ai_usage WHERE kind = 'report'").first<{ n: number }>();
    expect(usage?.n).toBe(3);
    // RT-0888: the owner's report also raises one info toast; partner reports raise none.
    const toasts = await env.DB.prepare("SELECT tier, title, dedupe FROM owner_alerts WHERE playbook = 'hub_notice'").all<{ tier: string; title: string; dedupe: string }>();
    expect(toasts.results).toHaveLength(1);
    expect(toasts.results[0]).toMatchObject({ tier: 'info', dedupe: 'weekly_report:2026-W47' });
    expect(toasts.results[0]!.title).toContain('2026-W47');

    const again = await runWeeklyReport(env, NOW + 300_000, client);
    expect(again.sent).toBe(0);
    expect(sent).toHaveLength(3);
    expect(client.calls).toBe(3);
  });

  it('falls back to the template when there is no key or the narrative has numbers', async () => {
    const { env } = mailEnv();
    await seed(env);
    await runWeeklyReport(env, NOW, fakeClient('Tuần này tiết kiệm 99 giờ và bảo vệ 1 tỉ đồng.'));
    const rows = await listWeeklyReports(ctxOf(env, OWNER));
    expect(rows.every((r) => r.prose_source === 'template')).toBe(true);
    expect(rows.every((r) => !/99 giờ/.test(r.narrative))).toBe(true);
    const { env: noKey } = mailEnv();
    await seed(noKey);
    await runWeeklyReport(noKey, NOW, null);
    expect((await listWeeklyReports(ctxOf(noKey, OWNER))).map((r) => r.prose_source)).toEqual(['template', 'template', 'template']);
  });

  it('does nothing before Monday 08:00 and shows a partner only its own organisation', async () => {
    const { env, sent } = mailEnv();
    await seed(env);
    expect((await runWeeklyReport(env, Date.parse('2026-11-23T00:30:00Z'), null)).built).toBe(0);
    expect(sent).toHaveLength(0);
    await runWeeklyReport(env, NOW, null);
    const mine = await listWeeklyReports(ctxOf(env, PARTNER));
    expect(mine.map((r) => r.audience)).toEqual(['org:acme']);
    const values = await recentValues(ctxOf(env, PARTNER));
    expect(values.map((v) => v.code)).not.toContain('RT-0003');
    expect(values.find((v) => v.code === 'RT-0001')?.method).toContain('Doanh thu bảo vệ');
  });

  it('retries a failed send on the next run without writing the report again', async () => {
    let fail = true;
    const sent: string[] = [];
    const env = testEnv({ EMAIL: { send: async (m: { to: string }) => { if (fail) throw new Error('smtp down'); sent.push(m.to); } }, EMAIL_FROM: 'rt@hubsite.example', OWNER_EMAILS: 'owner@example.com' } as never);
    await seed(env);
    const client = fakeClient('Tuần này hub làm việc đều.');
    const first = await runWeeklyReport(env, NOW, client);
    expect(first.sent).toBe(0);
    fail = false;
    const second = await runWeeklyReport(env, NOW + 300_000, client);
    expect(second.sent).toBe(3);
    expect(client.calls).toBe(3);
    expect(sent.sort()).toEqual(['an@acme.example', 'cu@sr.vn', 'owner@example.com']);
  });

  it('stops after MAX_ATTEMPTS failed builds and raises a job failure', async () => {
    const { env } = mailEnv({ OWNER_EMAILS: 'owner@example.com' } as Partial<Env>);
    await seed(env);
    const raw = (env.DB as unknown as { raw: { exec: (sql: string) => void } }).raw;
    raw.exec('DROP TABLE weekly_reports');
    const client = fakeClient('Tuần này hub làm việc đều.');
    for (let i = 0; i < 2; i += 1) {
      const run = await runWeeklyReport(env, NOW + i * 300_000, client);
      expect(run.failed).toBe(3);
    }
    await expect(runWeeklyReport(env, NOW + 600_000, client)).rejects.toThrow(/gave up after 3 attempts/);
    const calls = client.calls;
    const after = await runWeeklyReport(env, NOW + 900_000, client);
    expect(after).toMatchObject({ built: 0, sent: 0, failed: 0 });
    expect(client.calls).toBe(calls);
  });
});

