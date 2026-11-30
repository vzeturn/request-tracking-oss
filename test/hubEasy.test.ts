import { describe, expect, it } from 'vitest';
import type { Env } from '../src/env';
import { raiseGap } from '../src/services/aiLoop';
import { DEFAULT_TUNING, parseTuning } from '../src/services/dispatchTuning';
import { hubEasyHold, hubEasyMetrics, runHubEasy, sweepReads } from '../src/services/hubEasy';
import { blockedRequestOf, grantItems, resolveItems } from '../src/services/hubEasyGrant';
import { easyTuning } from '../src/services/hubEasyRuns';
import type { McpTool } from '../src/services/mcpClient';
import { opsHold } from '../src/services/opsAgent';
import { handoverProject } from '../src/services/opsChannel';
import { createRequest } from '../src/services/requests';
import { act } from '../src/services/workflow';
import { delivered, fakeClient, loopEnv, raw, reply } from './acceptKit';
import { AGENT, FEATURE, OWNER, PARTNER, ctxOf } from './d1';

// RT-1512 (ADR 0160): the hub settles easy requests itself: read-tool grants, alerts whose signal stopped, and AI
// acceptance checks that ended without a verdict.

const TOKEN = 'ops-root-key-PDA-0001';
const HOUR = 3_600_000;

/** A hand-written fake of pad-order's MCP console: lists its tools, records each method. */
function fakeConsole() {
  const calls: string[] = [];
  const tools: McpTool[] = [
    { name: 'tenant_domains' }, { name: 'set_domain' }, { name: 'pay' }, { name: 'library_account_action' },
    { name: 'sync_commands' }, { name: 'order_residue', annotations: { readOnlyHint: true } } as McpTool,
  ];
  const binding = {
    fetch: async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const msg = JSON.parse(await new Request(input, init).text()) as { id?: number; method: string };
      if (msg.id === undefined) return new Response(null, { status: 202 });
      calls.push(msg.method);
      const result = msg.method === 'tools/list' ? { tools } : { protocolVersion: '2025-06-18', capabilities: {} };
      return Response.json({ jsonrpc: '2.0', id: msg.id, result });
    },
  };
  return { binding, calls };
}

async function setup() {
  const fake = fakeConsole();
  const env = loopEnv({ OPS_PAD_ORDER: fake.binding } as never);
  await handoverProject(ctxOf(env, AGENT), {
    project_id: 'pad-order', mcp_url: 'https://ops.pda.test/mcp', mcp_token: TOKEN,
    read_tools: ['tenant_domains'], write_tools: ['set_domain'], blocked_tools: ['pay'],
  });
  return { env, calls: fake.calls };
}

async function grantFor(env: Env, missing: string[]): Promise<{ grant: number; blocked: number }> {
  const blocked = await delivered(env);
  raw(env).exec(`UPDATE requests SET project_id = 'pad-order' WHERE id = ${blocked}`);
  const filed = await raiseGap(env, { projectId: 'pad-order', blockedId: blocked, blockedPriority: 'normal', missing, by: 'accept' });
  expect(filed?.id).toBeTruthy();
  return { grant: filed!.id!, blocked };
}

const row = (env: Env, id: number) => raw(env).prepare('SELECT status, claimed_by, verification FROM requests WHERE id = ?').get(id) as
  { status: string; claimed_by: string; verification: string };
const runs = (env: Env) => raw(env).prepare('SELECT request_id, class, round_key, state, reason FROM hub_easy_runs ORDER BY id').all() as
  Array<{ request_id: number; class: string; round_key: string; state: string; reason: string }>;
const readTools = (env: Env): string[] => {
  const ops = raw(env).prepare("SELECT tool_policy FROM project_ops WHERE project_id = 'pad-order'").get() as { tool_policy: string };
  return (JSON.parse(ops.tool_policy) as { read_tools: string[] }).read_tools;
};

describe('grant parsing (pure)', () => {
  const description = 'Yêu cầu RT-0042 đang bị chặn: trợ lý kiểm tra nghiệm thu của hệ thống không làm tiếp được vì thiếu:\n' +
    '- Công cụ đọc sync.commands theo check\n- Token GitHub cho read_repo_evidence\n- Họ tên khách đầy đủ (không che) của folio\n\nCần dự án này cung cấp - không phải mục';
  it('reads the item list, the tool names, repo and refused items, and the blocked request', () => {
    const items = grantItems(description);
    expect(items.map((i) => i.tools)).toEqual([['sync_commands'], ['read_repo_evidence'], []]);
    expect(items.map((i) => [i.repo, i.refused])).toEqual([[false, false], [true, false], [false, true]]);
    expect(blockedRequestOf(description)).toBe(42);
    expect(grantItems('Không có danh sách.')).toEqual([]);
  });

  it('grants only listed console tools that read; never a write, a blocked or an AI-blocked tool', () => {
    const listed = new Map<string, McpTool>([
      ['tenant_domains', { name: 'tenant_domains' }], ['set_domain', { name: 'set_domain' }], ['pay', { name: 'pay' }],
      ['library_account_action', { name: 'library_account_action' }], ['order_residue', { name: 'order_residue', annotations: { readOnlyHint: true } } as McpTool],
      ['tenant_data', { name: 'tenant_data' }], ['sync_commands', { name: 'sync_commands' }],
    ]);
    const policy = { read_tools: ['tenant_domains'], write_tools: ['set_domain'], blocked_tools: ['pay', 'sync_commands'] };
    const item = (text: string, repo = false, refused = false) => ({ text, tools: text.split(' '), repo, refused });
    const [already, hinted, write, blocked, aiBlocked, unnamed, nameOnly, repo, refused, notListed] = resolveItems([
      item('tenant_domains'), item('order_residue'), item('set_domain'), item('sync_commands'), item('library_account_action'),
      item('tenant_data'), item('list_secrets'), item('github', true), item('tenant_domains', false, true), item('folio_get'),
    ], listed, policy, true);
    expect(already).toMatchObject({ ok: true, grant: [], already: ['tenant_domains'] });
    expect(hinted).toMatchObject({ ok: true, grant: ['order_residue'] });
    for (const no of [write, blocked, aiBlocked, unnamed, refused, notListed]) expect(no!.ok).toBe(false);
    expect(nameOnly).toMatchObject({ ok: false });
    expect(repo).toMatchObject({ ok: true });
    expect(resolveItems([item('github', true)], listed, policy, false)[0]!.ok).toBe(false);
  });
});

describe('hub easy lane: grants', () => {
  it('holds a fresh grant from the watchers, grants the read tools, delivers it and queues the blocked request', async () => {
    const { env, calls } = await setup();
    const { grant, blocked } = await grantFor(env, ['Công cụ đọc kết quả order_residue của tenant', 'tenant_domains']);
    const now = Date.now();
    expect(await hubEasyHold(env, grant, now)).toContain('RT-1512');
    expect(await opsHold(env, grant, now)).toContain('RT-1512');

    const report = await runHubEasy(env, now, { client: null });
    expect(report.grants).toEqual(['done']);
    expect(calls).toContain('tools/list');
    expect(readTools(env)).toEqual(['tenant_domains', 'order_residue']);
    const done = row(env, grant);
    expect(['delivered', 'accepted']).toContain(done.status);
    expect(done.claimed_by).toBe('');
    expect(done.verification).toMatch(/^1\. /);
    expect(done.verification).toContain('\n2. ');
    expect(done.verification).not.toContain(TOKEN);
    expect(runs(env)).toEqual([
      expect.objectContaining({ request_id: grant, class: 'grant', state: 'done' }),
      expect.objectContaining({ request_id: blocked, class: 'accept_rerun', round_key: `after_grant:${grant}`, state: 'queued' }),
    ]);
    const log = raw(env).prepare('SELECT amount_vnd FROM work_logs WHERE request_id = ?').get(grant) as { amount_vnd: number };
    expect(log.amount_vnd).toBe(0);
    expect(await hubEasyHold(env, grant, now)).toBe('');

    const metric = await hubEasyMetrics(env, now);
    expect(metric.hub_delivered).toBe(1);
    expect(metric.hub_share_pct).toBeGreaterThan(0);
    expect(metric.by_class.grant).toEqual({ done: 1 });
  });

  it('hands a grant it cannot fully settle back with one internal note, granting nothing it may not', async () => {
    const { env } = await setup();
    const { grant } = await grantFor(env, ['set_domain', 'Họ tên khách đầy đủ (không che) của folio']);
    const now = Date.now();
    const report = await runHubEasy(env, now, { client: null });
    expect(report.grants).toEqual(['handed_off']);
    expect(readTools(env)).toEqual(['tenant_domains']);
    expect(row(env, grant)).toMatchObject({ status: 'approved', claimed_by: '' });
    const note = raw(env).prepare('SELECT body, internal FROM comments WHERE request_id = ? ORDER BY id DESC').get(grant) as { body: string; internal: number };
    expect(note.internal).toBe(1);
    expect(note.body).toContain('0/2');
    expect(runs(env).filter((r) => r.class === 'accept_rerun')).toEqual([]);
    expect(await opsHold(env, grant, now)).not.toContain('RT-1512');
    expect((await runHubEasy(env, now + 60_000, { client: null })).grants).toEqual([]);
  });

  it('passes the production deliver gates (proof, acceptance, partner check) with its own reasons', async () => {
    const { env } = await setup();
    sweepLog(env, 1);
    const { grant } = await grantFor(env, ['order_residue']);
    const alert = await alertRequest(env, { lastAgoH: 30 });
    // The fixtures above deliver without proof; the gates go on (their production default) only for the hub's own work.
    raw(env).exec("DELETE FROM settings WHERE key IN ('deliver_proof_gate', 'accept_ai_gate', 'partner_check_gate', 'reopen_answer_gate')");
    const report = await runHubEasy(env, Date.now(), { client: null });
    expect(report).toMatchObject({ grants: ['done'], alerts: ['done'] });
    for (const id of [grant, alert]) expect(['delivered', 'accepted']).toContain(row(env, id).status);
  });

  it('does nothing when the grant class is switched off', async () => {
    const { env } = await setup();
    const { grant } = await grantFor(env, ['tenant_domains']);
    raw(env).exec(`INSERT INTO settings (key, value, updated_at) VALUES ('dispatch_tuning', '{"hub_easy_classes":[]}', '2026-11-28T00:00:00.000Z')`);
    expect(await hubEasyHold(env, grant, Date.now())).toBe('');
    expect(await runHubEasy(env, Date.now(), { client: null })).toEqual({ grants: [], alerts: [], reruns: [] });
  });
});

async function alertRequest(env: Env, opts: { lastAgoH: number; severity?: string; marker?: string }): Promise<number> {
  const created = await createRequest(ctxOf(env, PARTNER), FEATURE);
  await act(ctxOf(env, OWNER), created.id, 'approve', {});
  const marker = opts.marker ?? 'Hub phát hiện qua quét tín hiệu kênh vận hành (RT-0484).';
  const last = new Date(Date.now() - opts.lastAgoH * HOUR).toISOString();
  raw(env).exec(`UPDATE requests SET project_id = 'pad-order', type = 'bug', priority = 'high', severity = '${opts.severity ?? 'major'}',
    description = 'Hệ thống tự gửi cảnh báo.\n${marker}\nBằng chứng: system_health: agent offline' WHERE id = ${created.id}`);
  raw(env).exec(`INSERT INTO alert_incidents (project_id, fingerprint, request_id, count, first_at, last_at, last_comment_at)
    VALUES ('pad-order', 'fp-${created.id}', ${created.id}, 3, '${last}', '${last}', '${last}')`);
  return created.id;
}

const sweepLog = (env: Env, agoH: number, read = ['pad-order']) => raw(env).exec(
  `INSERT INTO settings (key, value, updated_at) VALUES ('signal_sweep_log', '${JSON.stringify([{ at: new Date(Date.now() - agoH * HOUR).toISOString(), read, unreachable: [], judged: true, filed: [] }])}', '2026-11-28T00:00:00.000Z')
   ON CONFLICT (key) DO UPDATE SET value = excluded.value`);

describe('hub easy lane: quiet alerts', () => {
  it('delivers an alert whose signal stopped while the sweep still reads the project', async () => {
    const { env } = await setup();
    sweepLog(env, 1);
    const id = await alertRequest(env, { lastAgoH: 30 });
    const report = await runHubEasy(env, Date.now(), { client: null });
    expect(report.alerts).toEqual(['done']);
    const done = row(env, id);
    expect(['delivered', 'accepted']).toContain(done.status);
    expect(done.verification).toContain('1. Nơi kiểm tra');
    expect(done.verification).toContain('\n2. ');
  });

  it('leaves alerts that are recent, critical, muted, from another source or unread by a fresh sweep', async () => {
    const { env } = await setup();
    const recent = await alertRequest(env, { lastAgoH: 2 });
    const critical = await alertRequest(env, { lastAgoH: 30, severity: 'critical' });
    const logs = await alertRequest(env, { lastAgoH: 30, marker: 'Hub phát hiện qua quét log Fly (RT-1012).' });
    sweepLog(env, 5);
    const stale = await alertRequest(env, { lastAgoH: 30 });
    expect((await runHubEasy(env, Date.now(), { client: null })).alerts).toEqual([]);
    sweepLog(env, 1);
    raw(env).exec(`INSERT INTO signal_mutes (project_id, tenant, signal, reason, created_by, created_at, expires_at)
      VALUES ('pad-order', '*', 'system_health', 'bảo trì', 'owner', '2026-11-28T00:00:00.000Z', '${new Date(Date.now() + HOUR).toISOString()}')`);
    expect((await runHubEasy(env, Date.now(), { client: null })).alerts).toEqual([]);
    for (const id of [recent, critical, logs, stale]) expect(row(env, id).status).toBe('approved');
  });

  it('reads the sweep log per source', () => {
    const entries = [{ at: '2026-11-28T10:00:00.000Z', read: ['pad-order'] }, { at: '2026-11-28T11:00:00.000Z', read: ['site-backup'], log_apps: ['x'] }];
    expect(sweepReads(entries, 'signal_sweep', 'pad-order')).toEqual(['2026-11-28T10:00:00.000Z']);
    expect(sweepReads(entries, 'log_scan', 'pad-order')).toEqual(['2026-11-28T11:00:00.000Z']);
  });
});

describe('hub easy lane: acceptance re-runs', () => {
  const failedCheck = (env: Env, id: number, n: number, agoMin: number) => {
    const at = raw(env).prepare('SELECT delivered_at FROM requests WHERE id = ?').get(id) as { delivered_at: string };
    for (let i = 0; i < n; i++) {
      const key = i === 0 ? at.delivered_at : `${at.delivered_at}#recheck:2026-11-28T0${i}:00:00.000Z`;
      raw(env).exec(`INSERT INTO accept_checks (request_id, delivered_at, state, created_at, finished_at)
        VALUES (${id}, '${key}', 'failed', '${new Date(Date.now() - (agoMin + i) * 60_000).toISOString()}', '${new Date().toISOString()}')`);
    }
  };

  it('runs a check that ended without a verdict again, within the retry cap', async () => {
    const env = loopEnv();
    const id = await delivered(env);
    failedCheck(env, id, 1, 45);
    const { client, calls } = fakeClient([reply([{ status: 'met' }, { status: 'met' }])]);
    const report = await runHubEasy(env, Date.now(), { client });
    expect(report.reruns).toEqual(['done']);
    expect(calls.length).toBeGreaterThan(0);
    const checks = raw(env).prepare('SELECT state FROM accept_checks WHERE request_id = ? ORDER BY id').all(id) as Array<{ state: string }>;
    expect(checks.length).toBe(2);
    expect(checks[1]!.state).not.toBe('failed');
  });

  it('waits out the re-run delay and stops after the retries', async () => {
    const env = loopEnv();
    const young = await delivered(env);
    failedCheck(env, young, 1, 5);
    const spent = await delivered(env);
    failedCheck(env, spent, 3, 45);
    const { client, calls } = fakeClient([reply([{ status: 'met' }])]);
    expect((await runHubEasy(env, Date.now(), { client })).reruns).toEqual([]);
    expect(calls).toEqual([]);
  });
});

describe('hub easy tuning', () => {
  it('parses the knobs with defaults and falls back to defaults past hub_easy_until', () => {
    const t = parseTuning(JSON.stringify({ hub_easy_classes: ['grant'], hub_easy_alert_quiet_hours: 2, hub_easy_until: '2026-11-01T00:00:00.000Z' }));
    expect(t.hub_easy_classes).toEqual(['grant']);
    expect(t.hub_easy_alert_quiet_hours).toBe(DEFAULT_TUNING.hub_easy_alert_quiet_hours);
    expect([...easyTuning(t, Date.parse('2026-11-28T00:00:00.000Z')).classes]).toEqual(DEFAULT_TUNING.hub_easy_classes);
    expect([...easyTuning({ ...t, hub_easy_until: '' }, Date.now()).classes]).toEqual(['grant']);
  });
});
