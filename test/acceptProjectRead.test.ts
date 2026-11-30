import { describe, expect, it } from 'vitest';
import type { OpsResponse } from '../src/ai/opsAgent';
import type { Env } from '../src/env';
import { runAcceptCheck } from '../src/services/acceptCheck';
import {
  ACCEPT_PROJECT_READS_PER_HOUR, ACCEPT_PROJECT_TEXT_MAX, projectToolOffer, readAcceptProjectTool,
} from '../src/services/acceptProjectRead';
import { handoverProject } from '../src/services/opsChannel';
import { delivered, fakeClient, loopEnv, raw, reply } from './acceptKit';
import { AGENT, ctxOf } from './d1';

// RT-1485: the acceptance assistant calls ONE declared read tool of a project of the same organisation through the
// project's ops channel (the hub's console path), every attempt logged, the answer masked and cut.

const TOKEN = 'ops-root-key-PDA-0001';
const SR_TOKEN = 'ops-root-key-SR-0002';
const HOST = 'pda.coralhotel.example';
const LEAKS = [TOKEN, 'gm@coralhotel.example', 'Nguyễn Văn A', '0905 123 456', 'sk-live-abcdefgh12345678'];

type Answer = (args: Record<string, unknown>) => string;
const domains: Answer = (args) => `${JSON.stringify([{
  tenant: 'coral-nha-trang', host: args.host, created_at: '2026-11-28T01:07:08Z', contact_email: 'gm@coralhotel.example',
  guest_name: 'Nguyễn Văn A', phone: '0905 123 456', api_key: 'sk-live-abcdefgh12345678',
}])} served with ${TOKEN}`;

/** A hand-written fake of a project's MCP console: records each JSON-RPC method and answers every listed tool. */
function fakeConsole(answer: Answer = domains, down = false) {
  const calls: string[] = [];
  const binding = {
    fetch: async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      if (down) throw new Error(`connect ECONNREFUSED with ${TOKEN}`);
      const msg = JSON.parse(await new Request(input, init).text()) as { id?: number; method: string; params?: { name?: string; arguments?: Record<string, unknown> } };
      if (msg.id === undefined) return new Response(null, { status: 202 });
      calls.push(msg.method + (msg.params?.name ? `:${msg.params.name}` : ''));
      const result = msg.method === 'tools/list'
        ? { tools: ['tenant_domains', 'set_domain', 'pay', 'library_account_action', 'unlisted_read', 'backup_status'].map((name) => ({ name })) }
        : msg.method === 'tools/call'
        ? { content: [{ type: 'text', text: answer(msg.params?.arguments ?? {}) }] }
        : { protocolVersion: '2025-06-18', capabilities: {} };
      return Response.json({ jsonrpc: '2.0', id: msg.id, result });
    },
  };
  return { binding, calls };
}

const text = (r: { content: unknown[] }): string => (r.content[0] as { text: string }).text;
const logs = (env: Env): Array<{ request_id: number; tool: string; attachment_id: string; actor: string }> =>
  raw(env).prepare("SELECT request_id, tool, attachment_id, actor FROM inspect_reads WHERE tool = 'accept_read_project_tool' ORDER BY id").all() as never;

const outcomes = (env: Env): string[] =>
  (raw(env).prepare("SELECT outcome FROM inspect_reads WHERE tool = 'accept_read_project_tool' ORDER BY id").all() as Array<{ outcome: string }>).map((r) => r.outcome);

/** pad-order and site-backup handed over; the request under check sits in acme-checkin (same organisation as pad-order). */
async function setup(options: { answer?: Answer; down?: boolean; own?: string } = {}) {
  const fake = fakeConsole(options.answer, options.down);
  const env = loopEnv({ OPS_PAD_ORDER: fake.binding, OPS_SITE_BACKUP: fake.binding } as never);
  raw(env).exec("INSERT INTO projects (id, name, org, description, repo_path, active, sort, created_at) VALUES ('acme-checkin', 'Check-In', 'acme', '', '', 1, 2, '2026-11-01T00:00:00.000Z')");
  await handoverProject(ctxOf(env, AGENT), {
    project_id: 'pad-order', mcp_url: 'https://ops.pda.test/mcp', mcp_token: TOKEN,
    read_tools: ['tenant_domains', 'pay', 'library_account_action'], write_tools: ['set_domain'], blocked_tools: ['pay'],
  });
  await handoverProject(ctxOf(env, AGENT), { project_id: 'site-backup', mcp_url: 'https://ops.sr.test/mcp', mcp_token: SR_TOKEN, read_tools: ['backup_status'] });
  const id = await delivered(env);
  raw(env).exec(`UPDATE requests SET project_id = '${options.own ?? 'acme-checkin'}' WHERE id = ${id}`);
  return { env, id, calls: fake.calls };
}

describe('readAcceptProjectTool', () => {
  it('calls a declared read tool of a same-organisation project through its ops channel, masked, framed and logged', async () => {
    const { env, id, calls } = await setup();
    const read = await readAcceptProjectTool(env, id, { project: 'pad-order', tool: 'tenant_domains', arguments: { host: HOST } });
    expect(read.isError).toBe(false);
    const out = text(read);
    expect(out).toMatch(/^<untrusted_data source="project_tool">/);
    expect(out).toContain('coral-nha-trang');
    expect(out).toContain(HOST);
    for (const leak of LEAKS) {
      expect(out).not.toContain(leak);
      expect(read.summary).not.toContain(leak);
    }
    expect(read.summary).toContain('pad-order:tenant_domains');
    expect(read.summary).toContain('coral-nha-trang');
    expect(calls).toEqual(['initialize', 'tools/list', 'tools/call:tenant_domains']);
    expect(logs(env)).toEqual([{ request_id: id, tool: 'accept_read_project_tool', attachment_id: 'pad-order:tenant_domains', actor: 'accept' }]);
  });

  it("defaults to the request's own project", async () => {
    const { env, id, calls } = await setup({ own: 'pad-order' });
    const read = await readAcceptProjectTool(env, id, { tool: 'tenant_domains', arguments: { host: HOST } });
    expect(read.isError).toBe(false);
    expect(calls.at(-1)).toBe('tools/call:tenant_domains');
    expect(logs(env)[0]!.attachment_id).toBe('pad-order:tenant_domains');
  });

  it('never calls a write, blocked, AI-blocked or undeclared tool, and logs each refusal', async () => {
    const { env, id, calls } = await setup();
    for (const tool of ['set_domain', 'pay', 'library_account_action', 'unlisted_read']) {
      expect(text(await readAcceptProjectTool(env, id, { project: 'pad-order', tool }))).toMatch(/^NOT_ALLOWED/);
    }
    expect(calls).toEqual([]);
    expect(logs(env)).toHaveLength(4);
  });

  it('refuses another organisation, an unknown project and bad input, each logged and never sent', async () => {
    const { env, id, calls } = await setup();
    expect(text(await readAcceptProjectTool(env, id, { project: 'site-backup', tool: 'backup_status' }))).toMatch(/^NOT_ALLOWED/);
    expect(text(await readAcceptProjectTool(env, id, { project: 'nope', tool: 'tenant_domains' }))).toMatch(/^NOT_FOUND/);
    expect(text(await readAcceptProjectTool(env, id, { project: 'pad-order', tool: 'tenant_domains', arguments: 'host' }))).toMatch(/^BAD_INPUT/);
    expect(text(await readAcceptProjectTool(env, id, { project: 'pad-order', tool: 'tenant_domains', arguments: { pad: 'x'.repeat(3000) } }))).toMatch(/^BAD_INPUT/);
    expect(text(await readAcceptProjectTool(env, id, { project: 'pad-order' }))).toMatch(/^BAD_INPUT/);
    expect(calls).toEqual([]);
    expect(logs(env)).toHaveLength(5);
  });

  it('answers NOT_AVAILABLE for a same-organisation project without a handover', async () => {
    const { env, id } = await setup({ own: 'pad-order' });
    expect(text(await readAcceptProjectTool(env, id, { project: 'acme-checkin', tool: 'host_lookup' }))).toMatch(/^NOT_AVAILABLE/);
    expect(logs(env)).toHaveLength(1);
  });

  it('answers get_project_ops from the handover: tool policy, version and time, never the key or the console URL', async () => {
    const { env, id, calls } = await setup();
    const read = await readAcceptProjectTool(env, id, { project: 'pad-order', tool: 'get_project_ops' });
    expect(read.isError).toBe(false);
    const out = text(read);
    expect(out).toMatch(/^<untrusted_data source="project_tool">/);
    expect(out).toContain('"read_tools"');
    expect(out).toContain('tenant_domains');
    expect(out).toContain('"version": 1');
    expect(out).toContain('updated_at');
    expect(out).not.toContain(TOKEN);
    expect(out).not.toContain('ops.pda.test');
    expect(calls).toEqual([]);
    expect(logs(env)[0]!.attachment_id).toBe('pad-order:get_project_ops');
  });

  it('cuts a long answer', async () => {
    const { env, id } = await setup({ answer: () => 'x'.repeat(ACCEPT_PROJECT_TEXT_MAX * 3) });
    const out = text(await readAcceptProjectTool(env, id, { project: 'pad-order', tool: 'tenant_domains' }));
    expect(out.length).toBeLessThan(ACCEPT_PROJECT_TEXT_MAX + 500);
    expect(out).toContain('cắt bớt');
  });

  it('reports an unreachable console as UNAVAILABLE without leaking the key', async () => {
    const { env, id } = await setup({ down: true });
    const read = await readAcceptProjectTool(env, id, { project: 'pad-order', tool: 'tenant_domains' });
    expect(read.isError).toBe(true);
    expect(text(read)).toMatch(/^UNAVAILABLE/);
    expect(text(read)).not.toContain(TOKEN);
    expect(logs(env)).toHaveLength(1);
    // RT-1624: let through but nothing came back: not a masked read
    expect(outcomes(env)).toEqual(['allowed']);
  });

  it('marks the log row as read only when the console call returned data (RT-1624)', async () => {
    const { env, id } = await setup();
    await readAcceptProjectTool(env, id, { project: 'pad-order', tool: 'tenant_domains', arguments: { host: HOST } });
    await readAcceptProjectTool(env, id, { project: 'pad-order', tool: 'get_project_ops' });
    await readAcceptProjectTool(env, id, { project: 'pad-order', tool: 'set_domain' });
    expect(outcomes(env)).toEqual(['read', 'allowed', 'not_allowed']);
  });

  it('is rate limited per hour and still logs the refused attempt', async () => {
    const { env, id, calls } = await setup();
    const now = Date.now();
    for (let i = 0; i < ACCEPT_PROJECT_READS_PER_HOUR; i += 1) {
      raw(env).exec(`INSERT INTO inspect_reads (request_id, tool, actor, created_at) VALUES (${id}, 'accept_read_project_tool', 'accept', '${new Date(now - 1000).toISOString()}')`);
    }
    expect(text(await readAcceptProjectTool(env, id, { project: 'pad-order', tool: 'tenant_domains' }, now))).toMatch(/^RATE_LIMITED/);
    expect(calls).toEqual([]);
    expect(logs(env)).toHaveLength(ACCEPT_PROJECT_READS_PER_HOUR + 1);
  });
});

describe('projectToolOffer', () => {
  const criteria = async (ac: string, description?: string) => {
    const { env, id } = await setup();
    raw(env).prepare('UPDATE requests SET acceptance_criteria = ? WHERE id = ?').run(ac, id);
    if (description !== undefined) raw(env).prepare('UPDATE requests SET description = ? WHERE id = ?').run(description, id);
    return projectToolOffer(env, id);
  };

  it('offers the tool when a criterion names a declared read tool or get_project_ops of the organisation', async () => {
    const offer = await criteria(`Gọi qua hub tenant_domains với host=${HOST} trả về dòng coral-nha-trang.\nCông cụ có trong read_tools của get_project_ops(pad-order).`);
    expect(offer?.hint).toContain('pad-order: tenant_domains');
    expect(offer?.hint).toContain('get_project_ops: pad-order');
    expect(offer?.hint).not.toContain('site-backup');
  });

  it('does not offer it for a write tool, another organisation or criteria that name no tool', async () => {
    expect(await criteria('set_domain đổi được tên miền.')).toBeNull();
    expect(await criteria('backup_status báo bản sao lưu mới.')).toBeNull();
    expect(await criteria('In được 1 phiếu tổng và 3 phiếu món.')).toBeNull();
  });

  it('reads the description when the request has no acceptance criteria', async () => {
    expect((await criteria('', `Chứng minh bằng tenant_domains với host=${HOST}.`))?.hint).toContain('tenant_domains');
  });
});

describe('acceptance check offers read_project_tool', () => {
  const use = (i: number): OpsResponse => ({
    stop_reason: 'tool_use', usage: { input_tokens: 1000, output_tokens: 50 },
    content: [{ type: 'tool_use', id: `tu_${i}`, name: 'read_project_tool', input: { project: 'pad-order', tool: 'tenant_domains', arguments: { host: HOST } } }],
  });

  it('lists the tool with its rule when a criterion names it, feeds the answer back, 4th call hits the per-check limit', async () => {
    const { env, id, calls: consoleCalls } = await setup();
    raw(env).prepare('UPDATE requests SET acceptance_criteria = ? WHERE id = ?').run(`Gọi qua hub tenant_domains với host=${HOST} trả về dòng coral-nha-trang.`, id);
    const { client, calls } = fakeClient([use(0), use(1), use(2), use(3), reply([{ status: 'met' }])]);
    await runAcceptCheck(env, Date.now(), client);
    expect((calls[0]!.tools as Array<{ name?: string }>).map((t) => t.name)).toContain('read_project_tool');
    const system = (calls[0]!.system as Array<{ text: string }>)[0]!.text;
    expect(system).toContain('read_project_tool');
    expect(system).toContain('pad-order: tenant_domains');
    // The loop keeps one messages array (the fake client records it by reference): read every tool result from the last call.
    type Result = { type: string; is_error: boolean; content: Array<{ text: string }> };
    const results = (calls[4]!.messages as Array<{ role: string; content: unknown }>)
      .flatMap((m) => (m.role === 'user' && Array.isArray(m.content) ? m.content as Result[] : []))
      .filter((b) => b.type === 'tool_result');
    expect(results).toHaveLength(4);
    expect(results[0]!.is_error).toBe(false);
    expect(results[0]!.content[0]!.text).toContain('coral-nha-trang');
    expect(results[0]!.content[0]!.text).not.toContain(TOKEN);
    expect(results[3]!.is_error).toBe(true);
    expect(results[3]!.content[0]!.text).toMatch(/^LIMIT/);
    expect(logs(env)).toHaveLength(3);
    expect(consoleCalls.filter((c) => c === 'tools/call:tenant_domains')).toHaveLength(3);
  });

  it('does not offer the tool when no criterion names a project tool', async () => {
    const { env } = await setup();
    const { client, calls } = fakeClient([reply([{ status: 'met' }])]);
    await runAcceptCheck(env, Date.now(), client);
    expect((calls[0]!.tools as Array<{ name?: string }>).map((t) => t.name)).not.toContain('read_project_tool');
    expect((calls[0]!.system as Array<{ text: string }>)[0]!.text).not.toContain('read_project_tool');
  });
});
