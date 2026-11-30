import { describe, expect, it } from 'vitest';
import { checkPolicy } from '../src/ai/acceptCheck';
import { allowedToolNames, toolsetFor } from '../src/ai/opsAgent';
import { HubConsole, type LocalTool } from '../src/ai/opsAgentLoop';
import { toolAnomalies } from '../src/services/aiAnomaly';
import { classifyTool } from '../src/services/opsChannel';
import { REPO_TOOLS_LINE, REPO_TOOL_NAMES, repoLocalTools } from '../src/services/opsRepoTools';
import { buildSystem } from '../src/services/opsAgent';
import type { OpsChannel } from '../src/services/opsChannel';
import type { Env } from '../src/env';
import { REPO_TOOLS } from '../src/services/repoTools';
import type { OpsTransport } from '../src/services/opsTransport';

const policy = { read_tools: ['orders'], write_tools: ['reprint'], blocked_tools: ['pay'], full_access: true };

describe('classifyTool (RT-0859)', () => {
  it('keeps declared lists first, blocked winning', () => {
    expect(classifyTool({ ...policy, read_tools: ['pay'] }, 'pay')).toBe('blocked');
    expect(classifyTool(policy, 'reprint')).toBe('write');
    expect(classifyTool(policy, 'orders')).toBe('read');
  });
  it('offers nothing undeclared without full access', () => {
    expect(classifyTool({ ...policy, full_access: false }, 'system_health')).toBeNull();
  });
  it('classes an undeclared tool by its name, a write word first and an unknown name as a write', () => {
    expect(classifyTool(policy, 'system_health')).toBe('read');
    expect(classifyTool(policy, 'tenants_list')).toBe('read');
    expect(classifyTool(policy, 'db_query')).toBe('read');
    expect(classifyTool(policy, 'db_execute')).toBe('write');
    expect(classifyTool(policy, 'outbox_retry')).toBe('write');
    expect(classifyTool(policy, 'mcp_key_revoke')).toBe('write');
    expect(classifyTool(policy, 'tenant_schema_migrate')).toBe('write');
    expect(classifyTool(policy, 'api_call')).toBe('write');
    expect(classifyTool(policy, 'frobnicate')).toBe('write');
  });
});

describe('read-only full access (acceptance check)', () => {
  it('allows every undeclared read but no write, declared or not', () => {
    const allowed = allowedToolNames(checkPolicy({ readTools: ['orders'], policy }));
    expect(allowed.has('orders')).toBe(true);
    expect(allowed.has('system_health')).toBe(true);
    expect(allowed.has('reprint')).toBe(false);
    expect(allowed.has('db_execute')).toBe(false);
    expect(allowed.has('pay')).toBe(false);
  });
  it('without a policy keeps the declared read tools alone', () => {
    const allowed = allowedToolNames(checkPolicy({ readTools: ['orders'] }));
    expect([...allowed]).toEqual(['orders']);
    expect(allowed.has('system_health')).toBe(false);
  });
  it('turns on only declared reads in the connector toolset', () => {
    const [set] = toolsetFor(checkPolicy({ readTools: ['orders'], policy })) as unknown as { default_config: { enabled: boolean }; configs: Record<string, unknown> }[];
    expect(set!.default_config.enabled).toBe(false);
    expect(Object.keys(set!.configs)).toEqual(['orders']);
  });
});

describe('anomalies under full access', () => {
  it('flags an undeclared write in a look-up, not a repository read', () => {
    expect(toolAnomalies(policy, 'lookup', [{ name: 'db_execute' }, { name: 'system_health' }, { name: 'repo_file' }]))
      .toEqual([{ kind: 'write_in_lookup', tool: 'db_execute' }]);
  });
});

describe('hub-run repository tools', () => {
  it('lists local tools beside the console and runs them hub-side, masked and framed', async () => {
    const calls: string[] = [];
    const transport: OpsTransport = {
      kind: 'internet', binding: null, kitValues: async () => ['kit-SECRET-1'],
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const msg = JSON.parse(await new Request(input, init).text()) as { id?: number; method: string; params?: { name?: string } };
        if (msg.id === undefined) return new Response(null, { status: 202 });
        calls.push(msg.method + (msg.params?.name ? `:${msg.params.name}` : ''));
        const result = msg.method === 'tools/list'
          ? { tools: [{ name: 'system_health' }, { name: 'repo_file', description: 'console twin' }] }
          : { protocolVersion: '2025-06-18', capabilities: {} };
        return Response.json({ jsonrpc: '2.0', id: msg.id, result });
      }) as typeof fetch,
    };
    const local: LocalTool[] = [{
      tool: { name: 'repo_file', description: 'hub repo reader', inputSchema: { type: 'object' } },
      run: async (args) => ({ text: `file ${String(args.path)} key=kit-SECRET-1`, isError: false }),
    }];
    const hub = await HubConsole.open('https://ops.example.com/mcp', 'tok', transport, allowedToolNames(policy), [], local);
    const names = hub.tools.map((t) => (t as { name: string }).name);
    expect(names).toEqual(['system_health', 'repo_file']);
    expect((hub.tools[1] as { description?: string }).description).toBe('hub repo reader');
    const answer = await hub.call('repo_file', { project: 'pad-order', path: 'README.md' });
    expect(answer.text).toContain('file README.md');
    expect(answer.text).not.toContain('kit-SECRET-1');
    expect(answer.framed.startsWith('<untrusted_data source="repo_tool">')).toBe(true);
    expect(calls).toEqual(['initialize', 'tools/list']);
  });
  it('keeps the public values it was opened with in tool answers and masks every other secret (RT-1621)', async () => {
    const sha = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';
    const other = 'f'.repeat(40);
    const transport: OpsTransport = {
      kind: 'internet', binding: null, kitValues: async () => ['kit-SECRET-1'],
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const msg = JSON.parse(await new Request(input, init).text()) as { id?: number; method: string };
        if (msg.id === undefined) return new Response(null, { status: 202 });
        const result = msg.method === 'tools/list' ? { tools: [] } : { protocolVersion: '2025-06-18', capabilities: {} };
        return Response.json({ jsonrpc: '2.0', id: msg.id, result });
      }) as typeof fetch,
    };
    const local: LocalTool[] = [{
      tool: { name: 'version', description: 'version', inputSchema: { type: 'object' } },
      run: async () => ({ text: `commit ${sha} build ${other} key=kit-SECRET-1`, isError: false }),
    }];
    const hub = await HubConsole.open('https://ops.example.com/mcp', 'tok', transport, allowedToolNames(policy), [], local, [sha]);
    const answer = await hub.call('version', {});
    expect(answer.text).toContain(sha);
    expect(answer.text).not.toContain(other);
    expect(answer.text).not.toContain('kit-SECRET-1');
    const plain = await HubConsole.open('https://ops.example.com/mcp', 'tok', transport, allowedToolNames(policy), [], local);
    expect((await plain.call('version', {})).text).not.toContain(sha);
  });
  it('exposes the four repository tools', () => {
    expect(REPO_TOOL_NAMES).toEqual(REPO_TOOLS.map((t) => t.name));
  });
  it('tells the agent about the code tools only under full access and builds one local tool per repository tool', () => {
    const channel = { projectId: 'pad-order', mcpUrl: 'u', token: 't', policy, runbook: '', version: 1 } as OpsChannel;
    expect(buildSystem(channel, 'PDA', 'change', Date.now(), false, true)).toContain(REPO_TOOLS_LINE);
    expect(buildSystem(channel, 'PDA', 'change', Date.now(), false, false)).not.toContain(REPO_TOOLS_LINE);
    expect(repoLocalTools({} as Env).map((l) => l.tool.name)).toEqual([...REPO_TOOL_NAMES]);
  });
});
