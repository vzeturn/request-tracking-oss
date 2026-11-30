import { describe, expect, it } from 'vitest';
import type { Env } from '../src/env';
import type { OpsClient, OpsResponse } from '../src/ai/opsAgent';
import { fromSse } from '../src/services/mcpClient';
import { handoverProject } from '../src/services/opsChannel';
import { fileAlert } from '../src/services/alertHooks';
import { act } from '../src/services/workflow';
import { REJUDGE_MS, SIGNAL_SLOT_MS, runSignalSweep } from '../src/services/signalSweep';
import { AGENT, OWNER, ctxOf, testEnv } from './d1';

const VAULT_KEY = btoa(String.fromCharCode(...new Uint8Array(32).map((_, i) => i + 1)));
const T0 = Date.parse('2026-11-21T03:00:00Z');

/** A fake console: answers initialize, tools/list and tools/call; `down` makes every call fail. */
function console_(state: { down: boolean; health: string; calls: string[] }) {
  return (async (_url: string, init: RequestInit) => {
    if (state.down) return new Response('bad gateway', { status: 502 });
    const msg = JSON.parse(String(init.body)) as { id?: number; method: string; params?: { name?: string } };
    if (msg.id === undefined) return new Response(null, { status: 202 });
    state.calls.push(msg.method + (msg.params?.name ? `:${msg.params.name}` : ''));
    const result = msg.method === 'initialize' ? { protocolVersion: '2025-06-18', capabilities: {} }
      : msg.method === 'tools/list' ? { tools: [
        { name: 'system_health', inputSchema: { type: 'object' } },
        { name: 'tenant_status', inputSchema: { type: 'object', required: ['tenant'] } },
        { name: 'find_order', inputSchema: { type: 'object' } },
        { name: 'errors_purge', inputSchema: { type: 'object' } },
      ] }
      : { content: [{ type: 'text', text: state.health }] };
    // Answer as SSE, the way most consoles do.
    return new Response(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result })}\n\n`,
      { status: 200, headers: { 'content-type': 'text/event-stream', 'mcp-session-id': 's-1' } });
  }) as unknown as typeof fetch;
}

function judge(problems: unknown[]) {
  const prompts: string[] = [];
  const client: OpsClient = { beta: { messages: { create: async (params) => {
    prompts.push(JSON.stringify(params.messages));
    return { stop_reason: 'end_turn', usage: { input_tokens: 2000, output_tokens: 100 }, content: [{ type: 'text', text: JSON.stringify({ problems }) }] } as OpsResponse;
  } } } };
  return { client, prompts };
}

async function setup() {
  const env: Env = testEnv({ OPS_VAULT_KEY: VAULT_KEY, ANTHROPIC_API_KEY: 'sk-test' });
  await handoverProject(ctxOf(env, AGENT), {
    project_id: 'pad-order', mcp_url: 'https://ops.example.com/mcp', mcp_token: 'tok',
    read_tools: ['system_health', 'tenant_status', 'find_order'], write_tools: ['errors_purge'], blocked_tools: [],
    runbook: 'x', summary: 'PDA', changes: 'y',
  });
  return env;
}

const incidents = async (env: Env) =>
  (await env.DB.prepare("SELECT id, severity, title FROM requests WHERE title LIKE '%Sự cố%' OR id IN (SELECT request_id FROM alert_incidents)").all<Record<string, unknown>>()).results;

describe('fromSse', () => {
  it('finds the answer for the id among other events', () => {
    const raw = ': ping\n\ndata: {"jsonrpc":"2.0","method":"note"}\n\ndata: {"jsonrpc":"2.0","id":3,"result":{"ok":1}}\n\n';
    expect(fromSse(raw, 3)).toMatchObject({ result: { ok: 1 } });
    expect(fromSse(raw, 4)).toBeNull();
  });
});

describe('runSignalSweep', () => {
  it('reads only allowed signal tools without required args and files what the judge names', async () => {
    const env = await setup();
    const state = { down: false, health: 'outbox: 40 rows stuck since 02:10', calls: [] as string[] };
    const { client, prompts } = judge([{ project_id: 'pad-order', severity: 'critical', title: 'Hàng đợi outbox kẹt', tenant: '', evidence: 'system_health: outbox 40 rows stuck' }]);
    const report = await runSignalSweep(env, T0, client, console_(state));
    expect(state.calls).toEqual(['initialize', 'tools/list', 'tools/call:system_health']);
    expect(prompts[0]).toContain('outbox: 40 rows stuck');
    expect(report.filed).toHaveLength(1);
    expect(report.filed[0]).toMatchObject({ created: true });
    expect(await incidents(env)).toHaveLength(1);

    // Same slot: nothing runs. Next slot with only numbers changed: no new judge call.
    expect((await runSignalSweep(env, T0 + 1000, client, console_(state))).ran).toBe(false);
    state.health = 'outbox: 41 rows stuck since 02:40';
    const again = await runSignalSweep(env, T0 + SIGNAL_SLOT_MS, client, console_(state));
    expect(again.judged).toBe(false);
    expect(prompts).toHaveLength(1);
    // After the re-judge interval it looks again; the repeat lands on the open incident.
    const later = await runSignalSweep(env, T0 + REJUDGE_MS + SIGNAL_SLOT_MS, client, console_(state));
    expect(later.filed[0]).toMatchObject({ created: false });
    expect(await incidents(env)).toHaveLength(1);
  });

  it('keeps one incident per project + signal however the judge words the title (RT-0574)', async () => {
    const env = await setup();
    const state = { down: false, health: 'backup: none for 10/10 branches', calls: [] as string[] };
    const answers = [
      [{ project_id: 'pad-order', severity: 'warning', title: 'Chi nhánh không có bản sao lưu', signal: 'system_health/no_backup', tenant: '', evidence: 'system_health: no backup' }],
      [{ project_id: 'pad-order', severity: 'warning', title: 'Toàn bộ chi nhánh thiếu sao lưu', signal: 'System_Health / No Backup', tenant: 'hcm1', evidence: 'system_health: no backup' }],
    ];
    const prompts: string[] = [];
    const client: OpsClient = { beta: { messages: { create: async (params) => {
      prompts.push(JSON.stringify(params.messages));
      const problems = answers.shift() ?? [];
      return { stop_reason: 'end_turn', usage: { input_tokens: 2000, output_tokens: 100 }, content: [{ type: 'text', text: JSON.stringify({ problems }) }] } as OpsResponse;
    } } } };
    const first = await runSignalSweep(env, T0, client, console_(state));
    expect(first.filed[0]).toMatchObject({ created: true });
    const code = first.filed[0]!.request!;
    // The next judgement sees the open incident and its signal.
    const second = await runSignalSweep(env, T0 + REJUDGE_MS + SIGNAL_SLOT_MS, client, console_(state));
    expect(prompts[1]).toContain(code);
    expect(prompts[1]).toContain('system_health/no_backup');
    expect(second.filed[0]).toMatchObject({ created: false, request: code });
    expect(await incidents(env)).toHaveLength(1);
  });

  it('lands on an open incident the judge names as same_as, even one filed before signals had keys (RT-0574)', async () => {
    const env = await setup();
    const state = { down: false, health: 'backup: none', calls: [] as string[] };
    const legacy = judge([{ project_id: 'pad-order', severity: 'warning', title: 'Không có sao lưu', tenant: '', evidence: 'x' }]);
    const first = await runSignalSweep(env, T0, legacy.client, console_(state));
    const code = first.filed[0]!.request!;
    const named = judge([{ project_id: 'pad-order', severity: 'warning', title: 'Sao lưu vắng mặt ở mọi chi nhánh', signal: 'system_health/no_backup', same_as: code, tenant: '', evidence: 'x' }]);
    const second = await runSignalSweep(env, T0 + REJUDGE_MS + SIGNAL_SLOT_MS, named.client, console_(state));
    expect(second.filed[0]).toMatchObject({ created: false, request: code });
    expect(named.prompts[0]).toContain('chưa có khoá');
    // The key the judge gave is now the incident's: the key alone, without same_as, lands on it.
    const keyOnly = judge([{ project_id: 'pad-order', severity: 'warning', title: 'Thiếu sao lưu', signal: 'system_health/no_backup', tenant: '', evidence: 'x' }]);
    const keyed = await runSignalSweep(env, T0 + 2 * REJUDGE_MS + SIGNAL_SLOT_MS, keyOnly.client, console_(state));
    expect(keyed.filed[0]).toMatchObject({ created: false, request: code });
    // A same_as that is not an open incident of this project is ignored: a new incident opens.
    const bogus = judge([{ project_id: 'pad-order', severity: 'warning', title: 'Agent mất liên lạc', signal: 'system_health/agent_offline', same_as: 'RT-9999', tenant: '', evidence: 'x' }]);
    const third = await runSignalSweep(env, T0 + 3 * REJUDGE_MS + SIGNAL_SLOT_MS, bogus.client, console_(state));
    expect(third.filed[0]).toMatchObject({ created: true });
    expect(await incidents(env)).toHaveLength(2);
  });

  it('files an incident when a console cannot be read two sweeps running', async () => {
    const env = await setup();
    const state = { down: true, health: '', calls: [] as string[] };
    const first = await runSignalSweep(env, T0, null, console_(state));
    expect(first.unreachable).toEqual(['pad-order']);
    expect(first.errors?.['pad-order']).toBeTruthy();
    const { signalSweepLog } = await import('../src/services/hubLogs');
    const logged = (await signalSweepLog(env, { project_id: 'pad-order' }, T0)).sweeps[0]!;
    expect(logged.errors?.['pad-order']).toBe(first.errors!['pad-order']);
    expect(first.filed).toHaveLength(0);
    const second = await runSignalSweep(env, T0 + SIGNAL_SLOT_MS, null, console_(state));
    expect(second.filed[0]).toMatchObject({ created: true });
    const [row] = await incidents(env);
    expect(String(row!.title)).toContain('kênh vận hành');
  });

  it('fileAlert ignores a sameAs of another project or of a closed incident (RT-0574)', async () => {
    const env = await setup();
    const defer = (w: Promise<unknown>) => { void w; };
    const alert = (title: string, signal: string, sameAs?: number) =>
      ({ severity: 'warning' as const, title, text: title, tenant: '', signal, ...(sameAs ? { sameAs } : {}) });
    const other = await fileAlert(env, defer, 'site-backup', alert('Sao lưu trễ', 'backup_status/late'), T0);
    const otherId = Number(other.request!.slice(3));
    const comments = async (id: number) => (await env.DB.prepare('SELECT COUNT(*) AS n FROM comments WHERE request_id = ?').bind(id).first<{ n: number }>('n'));
    const before = await comments(otherId);
    const cross = await fileAlert(env, defer, 'pad-order', alert('Hàng đợi kẹt', 'system_health/queue_stuck', otherId), T0 + 1000);
    expect(cross).toMatchObject({ created: true });
    expect(cross.request).not.toBe(other.request);
    expect(await comments(otherId)).toBe(before);

    const closed = await fileAlert(env, defer, 'pad-order', alert('Agent mất liên lạc', 'system_health/agent_offline'), T0 + 2000);
    const closedId = Number(closed.request!.slice(3));
    await act(ctxOf(env, OWNER), closedId, 'cancel', { note: 'Đã xử lý.' });
    const after = await fileAlert(env, defer, 'pad-order', alert('Kết nối PMS hỏng', 'system_health/pms_down', closedId), T0 + 3000);
    expect(after).toMatchObject({ created: true });
    expect(after.request).not.toBe(closed.request);
  });
});
