import type { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import type { Env } from '../src/env';
import { hubCallAsk, noticeFor } from '../src/services/hubCalls';
import { unseenAlerts } from '../src/services/ownerAlerts';
import { OWNER, ctxOf, testEnv } from './d1';

// RT-1304: by default the hub decides a call in its authority without a request; 'on' keeps the request (the older cases).
function hubEnv(requests: 'on' | '' = 'on'): Env {
  const env = testEnv();
  if (requests) (env.DB as unknown as { raw: DatabaseSync }).raw.exec("INSERT INTO settings (key, value, updated_at) VALUES ('hub_call_requests', 'on', '2026-11-01T00:00:00.000Z')");
  (env.DB as unknown as { raw: DatabaseSync }).raw.exec(
    `INSERT INTO projects (id, name, org, description, repo_path, cost_project_id, active, sort, created_at)
     VALUES ('request-tracking', 'Request Tracking', 'sr', '', '~/Projects/request-tracking', NULL, 1, 50, '2026-11-01T00:00:00.000Z')`,
  );
  return env;
}

const callRow = (env: Env) => env.DB.prepare(
  "SELECT id, status, waiting_on, waiting_options, description FROM requests WHERE project_id = 'request-tracking' ORDER BY id DESC LIMIT 1",
).first<{ id: number; status: string; waiting_on: string; waiting_options: string; description: string }>();

describe('hub calls with options (RT-0879)', () => {
  it('by default the hub decides a call in its authority itself: no request, no question, no toast (RT-1304)', async () => {
    const env = hubEnv('');
    const send = noticeFor(env, 'health_check');
    await send('Job lessons lỗi 3 lần liền\nChi tiết: timeout', true);
    await send('Job lessons lỗi 4 lần liền\nChi tiết: timeout', true);
    expect(await callRow(env)).toBeNull();
    expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM decision_asks').first<{ n: number }>()).toMatchObject({ n: 0 });
    expect(await unseenAlerts(ctxOf(env, OWNER))).toHaveLength(0);
  });

  it('asks with the recommended option first and three choices', () => {
    const ask = hubCallAsk('health_check', '**Lỗi** job lessons\nchi tiết');
    expect(ask.options).toHaveLength(3);
    expect(ask.options[0]).toMatchObject({ label: 'AI xử lý theo chẩn đoán', recommended: true });
    expect(ask.options.filter((o) => o.recommended)).toHaveLength(1);
    expect(ask.analysis.need).toBe('Lỗi job lessons · chi tiết');
    expect(hubCallAsk('vault_rotation', 'x').options[0]?.label).toBe('AI cấp lại secret id và chạy lại');
  });

  it('no call files a request any more, even with the old setting on; a call for the owner is a toast (owner 2026-11-27)', async () => {
    const env = hubEnv();
    const send = noticeFor(env, 'health_check');
    await send('Job lessons lỗi 3 lần liền\nChi tiết: timeout', true);
    await send('Hết hạn mức, cần nâng gói trả phí Cloudflare', true);
    await send('Lô 935 im lặng 987 phút', true);
    expect(await callRow(env)).toBeNull();
    expect(await unseenAlerts(ctxOf(env, OWNER))).not.toHaveLength(0);
  });

  it('a legacy open call request is never re-asked: no new wait, no decision ask, no new request (RT-1448)', async () => {
    const env = hubEnv();
    const raw = (env.DB as unknown as { raw: DatabaseSync }).raw;
    raw.exec(`INSERT INTO requests (project_id, type, priority, title, description, status, waiting_on, requester_name, requester_email, created_at, updated_at)
      VALUES ('request-tracking', 'feature', 'high', 'Hub cần anh: Hub tự kiểm tra: có việc cần anh', 'x', 'in_progress', 'scheduled', 'AI hub', 'system:hub-call', '2026-11-01T00:00:00.000Z', '2026-11-01T00:00:00.000Z')`);
    const legacy = { id: Number((await env.DB.prepare('SELECT MAX(id) AS id FROM requests').first<{ id: number }>())?.id) };
    raw.exec("INSERT INTO settings (key, value, updated_at) VALUES ('hub_call_request:health_check', '"+legacy.id+"', '2026-11-01T00:00:00.000Z')");
    const send = noticeFor(env, 'health_check');
    await send('Sự cố RT-1394 đã duyệt 50 phút chưa ai nhận\nHết hạn mức, cần nâng gói trả phí', true);
    await send('Sự cố RT-1395 đã duyệt 60 phút chưa ai nhận\nHết hạn mức, cần nâng gói trả phí', true);
    expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM requests').first<{ n: number }>()).toMatchObject({ n: 1 });
    expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM decision_asks').first<{ n: number }>()).toMatchObject({ n: 0 });
    expect(await env.DB.prepare("SELECT waiting_on FROM requests WHERE id = ?").bind(legacy.id).first<{ waiting_on: string }>()).toMatchObject({ waiting_on: 'scheduled' });
  });

  it('the same owner-tier finding is one toast, not one per run (dedupe, RT-1448)', async () => {
    const env = hubEnv();
    const send = noticeFor(env, 'health_check');
    await send('Hết hạn mức, cần nâng gói trả phí Cloudflare (lần 1)', true);
    await send('Hết hạn mức, cần nâng gói trả phí Cloudflare (lần 2)', true);
    const alerts = await unseenAlerts(ctxOf(env, OWNER));
    expect(alerts).toHaveLength(1);
  });

  it('a handling job still raises its toast and opens no request', async () => {
    const env = hubEnv();
    await noticeFor(env, 'watcher_check')('Máy imac ngừng điểm danh', true);
    expect(await callRow(env)).toBeNull();
    const [alert] = await unseenAlerts(ctxOf(env, OWNER));
    expect(alert).toMatchObject({ playbook: 'hub_watcher' });
  });
});
