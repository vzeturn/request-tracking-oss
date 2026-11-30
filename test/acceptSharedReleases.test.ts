import { describe, expect, it } from 'vitest';
import { projectToolOffer, readAcceptProjectTool, SHARED_PLATFORM_READS } from '../src/services/acceptProjectRead';
import { handoverProject } from '../src/services/opsChannel';
import { delivered, loopEnv, raw } from './acceptKit';
import { AGENT, ctxOf } from './d1';

// RT-1501: a pad-order check (organisation acme) may read the dl-agent release history of the shared platform
// (dev-library, organisation general): release tools only, never another general tool, never another partner's org.

const TOKEN = 'dl-root-key-0001';

function fakeConsole() {
  const calls: string[] = [];
  const binding = {
    fetch: async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const msg = JSON.parse(await new Request(input, init).text()) as { id?: number; method: string; params?: { name?: string } };
      if (msg.id === undefined) return new Response(null, { status: 202 });
      calls.push(msg.method + (msg.params?.name ? `:${msg.params.name}` : ''));
      const result = msg.method === 'tools/list'
        ? { tools: ['list_releases', 'release_gate', 'list_agents', 'admin_get'].map((name) => ({ name })) }
        : msg.method === 'tools/call'
        ? { content: [{ type: 'text', text: JSON.stringify([{ version: '1.3.75', channel: 'stable', canary_passed: true }]) + ` via ${TOKEN}` }] }
        : { protocolVersion: '2025-06-18', capabilities: {} };
      return Response.json({ jsonrpc: '2.0', id: msg.id, result });
    },
  };
  return { binding, calls };
}

async function setup(criteria = '') {
  const fake = fakeConsole();
  const env = loopEnv({ OPS_DEV_LIBRARY: fake.binding, OPS_SITE_BACKUP: fake.binding } as never);
  raw(env).exec("INSERT OR IGNORE INTO projects (id, name, org, description, repo_path, active, sort, created_at) VALUES ('dev-library', 'DevLibrary', 'general', '', '', 1, 50, '2026-11-01T00:00:00.000Z')");
  raw(env).exec("INSERT OR IGNORE INTO projects (id, name, org, description, repo_path, active, sort, created_at) VALUES ('acme-checkin', 'Check-In', 'acme', '', '', 1, 2, '2026-11-01T00:00:00.000Z')");
  await handoverProject(ctxOf(env, AGENT), { project_id: 'dev-library', mcp_url: 'https://agent.dl.test/mcp', mcp_token: TOKEN, read_tools: ['list_releases', 'release_gate', 'list_agents', 'admin_get'] });
  await handoverProject(ctxOf(env, AGENT), { project_id: 'site-backup', mcp_url: 'https://ops.sr.test/mcp', mcp_token: 'sr-key-0002', read_tools: ['backup_status'] });
  const id = await delivered(env);
  raw(env).prepare("UPDATE requests SET project_id = 'acme-checkin', acceptance_criteria = ? WHERE id = ?").run(criteria, id);
  return { env, id, calls: fake.calls };
}

const text = (r: { content: unknown[] }): string => (r.content[0] as { text: string }).text;

describe('shared platform release reads (RT-1501)', () => {
  it('lets another organisation read list_releases and release_gate of the shared platform, masked', async () => {
    const { env, id, calls } = await setup();
    const read = await readAcceptProjectTool(env, id, { project: 'dev-library', tool: 'list_releases' });
    expect(read.isError).toBe(false);
    expect(text(read)).toContain('1.3.75');
    expect(text(read)).not.toContain(TOKEN);
    expect(calls).toContain('tools/call:list_releases');
    expect((await readAcceptProjectTool(env, id, { project: 'dev-library', tool: 'release_gate', arguments: { version: '1.3.75' } })).isError).toBe(false);
  });

  it('refuses every other shared-platform tool and other organisations, without reaching the console', async () => {
    const { env, id, calls } = await setup();
    expect(text(await readAcceptProjectTool(env, id, { project: 'dev-library', tool: 'admin_get' }))).toMatch(/^NOT_ALLOWED/);
    expect(text(await readAcceptProjectTool(env, id, { project: 'dev-library', tool: 'list_agents' }))).toMatch(/^NOT_ALLOWED/);
    expect(text(await readAcceptProjectTool(env, id, { project: 'site-backup', tool: 'backup_status' }))).toMatch(/^NOT_ALLOWED/);
    expect(calls).toEqual([]);
    expect([...SHARED_PLATFORM_READS].sort()).toEqual(['list_releases', 'release_gate']);
  });

  it('offers the release tools when a criterion is about a release rollout, and not otherwise', async () => {
    const rollout = await setup('dl-agent 1.3.75 đã qua canary và lên stable.');
    expect((await projectToolOffer(rollout.env, rollout.id))?.hint).toContain('dev-library: list_releases, release_gate');
    const other = await setup('In được 1 phiếu tổng.');
    expect(await projectToolOffer(other.env, other.id)).toBeNull();
  });
});
