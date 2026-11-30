import { describe, expect, it } from 'vitest';
import type { Env } from '../src/env';
import type { OpsClient, OpsResponse } from '../src/ai/opsAgent';
import { fileAlert } from '../src/services/alertHooks';
import { handoverProject } from '../src/services/opsChannel';
import { SIGNAL_SLOT_MS, runSignalSweep } from '../src/services/signalSweep';
import { createMute, endMute, listMutes, muteCovers } from '../src/services/signalMutes';
import { callTool } from '../src/mcp/tools';
import { AGENT, OWNER, PARTNER, ctxOf, testEnv } from './d1';

const T0 = Date.parse('2026-11-22T03:00:00Z');
const HOUR = 3600_000;
const VAULT_KEY = btoa(String.fromCharCode(...new Uint8Array(32).map((_, i) => i + 1)));
const defer = (w: Promise<unknown>) => { void w; };
const alert = (title: string, tenant: string, signal = 'system_health/agent_offline') =>
  ({ severity: 'warning' as const, title, text: title, tenant, signal });
const incidentCount = async (env: Env) =>
  (await env.DB.prepare('SELECT COUNT(*) AS n FROM alert_incidents').first<{ n: number }>('n'));

describe('signal mutes (RT-0711)', () => {
  it('matches the tenant field or a branch code named in the title, and the signal when one is set', () => {
    expect(muteCovers({ tenant: 'KHO-CN173', signal: '' }, alert('Agent mất liên lạc', 'kho-cn173'))).toBe(true);
    expect(muteCovers({ tenant: 'KHO-CN173', signal: '' }, alert('Chi nhánh KHO-CN173 không đồng bộ', ''))).toBe(true);
    expect(muteCovers({ tenant: 'KHO-CN173', signal: '' }, alert('Chi nhánh KHO-CN174 không đồng bộ', 'KHO-CN174'))).toBe(false);
    expect(muteCovers({ tenant: 'KHO-CN173', signal: 'system_health/agent_offline' }, alert('x', 'KHO-CN173'))).toBe(true);
    expect(muteCovers({ tenant: 'KHO-CN173', signal: 'system_health/pms_down' }, alert('x', 'KHO-CN173'))).toBe(false);
    expect(muteCovers({ tenant: 'ab', signal: '' }, alert('ab', 'ab'))).toBe(false);
    expect(muteCovers({ tenant: 'KHO-CN173', signal: '' }, alert('Chi nhánh KHO-CN1730 không đồng bộ', 'KHO-CN1730'))).toBe(false);
    expect(muteCovers({ tenant: 'KHO-CN173', signal: '' }, alert('x', 'pda/KHO-CN173'))).toBe(true);
    expect(muteCovers({ tenant: 'KHO-CN173', signal: '' }, { ...alert('Chi nhánh KHO-CN173: PMS hỏng', ''), severity: 'critical' })).toBe(true);
  });

  it('matches a branch code that only appears in the evidence text when it is the one branch named there (RT-0783)', () => {
    const mute = { tenant: 'KHO-CN173', signal: '' };
    const withText = (text: string) => ({ ...alert('Chi nhánh ngừng đồng bộ và chốt dữ liệu quá lâu', 'Warning Zone'), text });
    expect(muteCovers(mute, withText('sync_health: chi nhánh KHO-CN173 có problems [sync_stale], last_sync_at 2026-11-20'))).toBe(true);
    // Several branches in one alert: the mute must not swallow the others.
    expect(muteCovers(mute, withText('sync_health: KHO-CN173, KHO-DD211 và KHO_LDZ có problems [no_backup]'))).toBe(false);
    expect(muteCovers(mute, withText('sync_health: KHO-CN1730 có problems [sync_stale]'))).toBe(false);
    // The sweep prefix cites its own request code (RT-0484): it is not a branch code (RT-0773).
    expect(muteCovers(mute, withText('Hub phát hiện qua quét tín hiệu kênh vận hành (RT-0484).\nBằng chứng: sync_health: KHO-CN173 có problems sync_stale, last_sync_at 2026-11-20'))).toBe(true);
    expect(muteCovers(mute, withText('sync_health: with_problems 10/10, ví dụ KHO-DD211'))).toBe(false);
  });

  it('matches a mute named by the branch display name when the evidence names only that branch (RT-0773)', () => {
    const mute = { tenant: 'WARNING ZONE 173', signal: '' };
    const withText = (text: string) => ({ ...alert('Chi nhánh ngừng đồng bộ và chốt dữ liệu quá lâu', 'Warning Zone'), text });
    expect(muteCovers(mute, withText('sync_health: WARNING ZONE 173 last_sync_at 2026-11-20T17:25:46Z, problems có "sync_stale"'))).toBe(true);
    expect(muteCovers(mute, withText('sync_health: WARNING ZONE 1730 last_sync_at 2026-11-20'))).toBe(false);
    expect(muteCovers(mute, withText('sync_health: WARNING ZONE 173 và KHO-DD211 có problems [no_backup]'))).toBe(false);
  });

  it('creates a mute with reason and expiry, skips and counts matching alerts, and ends by itself', async () => {
    const env = testEnv();
    const mute = await createMute(ctxOf(env, OWNER), { project_id: 'pad-order', tenant: 'KHO-CN173', reason: 'Máy tại quán đang tắt', hours: 2 }, T0);
    expect(mute).toMatchObject({ tenant: 'KHO-CN173', signal: '', reason: 'Máy tại quán đang tắt', expires_at: new Date(T0 + 2 * HOUR).toISOString() });

    const muted = await fileAlert(env, defer, 'pad-order', alert('Agent mất liên lạc', 'KHO-CN173'), T0 + HOUR);
    expect(muted).toMatchObject({ request: null, created: false });
    expect(muted.note).toContain(`muted by #${mute.id}`);
    expect(await incidentCount(env)).toBe(0);
    // Another branch of the same project still files.
    const other = await fileAlert(env, defer, 'pad-order', alert('Agent mất liên lạc', 'KHO-CN174'), T0 + HOUR);
    expect(other).toMatchObject({ created: true });
    const [row] = await listMutes(ctxOf(env, OWNER), 'pad-order', false, T0 + HOUR);
    expect(row).toMatchObject({ id: mute.id, hits: 1, last_hit_at: new Date(T0 + HOUR).toISOString(), state: 'active' });

    // Past expiry the same alert is filed again (here on the open incident of its signal), with no clean-up step.
    const after = await fileAlert(env, defer, 'pad-order', alert('Agent mất liên lạc', 'KHO-CN173'), T0 + 2 * HOUR + 1);
    expect(after).toMatchObject({ request: other.request, note: 'repeat 2' });
    expect(await listMutes(ctxOf(env, OWNER), 'pad-order', false, T0 + 2 * HOUR + 1)).toEqual([]);
    const [old] = await listMutes(ctxOf(env, OWNER), 'pad-order', true, T0 + 2 * HOUR + 1);
    expect(old).toMatchObject({ state: 'expired', hits: 1 });
  });

  it('end stops a mute early; validation refuses bad input and non-staff callers', async () => {
    const env = testEnv();
    const ctx = ctxOf(env, AGENT);
    const mute = await createMute(ctx, { project_id: 'pad-order', tenant: 'KHO-CN173', reason: 'tắt máy', until: new Date(T0 + 5 * HOUR).toISOString() }, T0);
    await endMute(ctx, mute.id, T0 + HOUR);
    await expect(endMute(ctx, mute.id, T0 + HOUR)).rejects.toThrow(/No running mute/);
    expect(await fileAlert(env, defer, 'pad-order', alert('Agent mất liên lạc', 'KHO-CN173'), T0 + 2 * HOUR)).toMatchObject({ created: true });

    await expect(createMute(ctx, { project_id: 'pad-order', tenant: 'KHO-CN173', reason: '' }, T0)).rejects.toThrow(/reason/);
    await expect(createMute(ctx, { project_id: 'pad-order', tenant: 'K1', reason: 'x' }, T0)).rejects.toThrow(/tenant/);
    await expect(createMute(ctx, { project_id: 'pad-order', tenant: 'KHO-CN173', reason: 'x', hours: 31 * 24 }, T0)).rejects.toThrow(/30 days/);
    await expect(createMute(ctx, { project_id: 'pad-order', tenant: 'KHO-CN173', reason: 'x', until: '2020-01-01T00:00:00Z' }, T0)).rejects.toThrow(/future/);
    await expect(createMute(ctx, { project_id: 'nope', tenant: 'KHO-CN173', reason: 'x' }, T0)).rejects.toThrow(/Unknown project/);
    await expect(createMute(ctxOf(env, PARTNER), { project_id: 'pad-order', tenant: 'KHO-CN173', reason: 'x' }, T0)).rejects.toThrow();
  });

  it('the signal sweep files nothing for a muted branch and logs it as muted', async () => {
    const env: Env = testEnv({ OPS_VAULT_KEY: VAULT_KEY, ANTHROPIC_API_KEY: 'sk-test' });
    await handoverProject(ctxOf(env, AGENT), {
      project_id: 'pad-order', mcp_url: 'https://ops.example.com/mcp', mcp_token: 'tok',
      read_tools: ['system_health'], write_tools: [], blocked_tools: [], runbook: 'x', summary: 'PDA', changes: 'y',
    });
    const consoleFetch = (async (_url: string, init: RequestInit) => {
      const msg = JSON.parse(String(init.body)) as { id?: number; method: string };
      if (msg.id === undefined) return new Response(null, { status: 202 });
      const result = msg.method === 'initialize' ? { protocolVersion: '2025-06-18', capabilities: {} }
        : msg.method === 'tools/list' ? { tools: [{ name: 'system_health', inputSchema: { type: 'object' } }] }
        : { content: [{ type: 'text', text: 'WARN agent KHO-CN173 offline 3h' }] };
      return Response.json({ jsonrpc: '2.0', id: msg.id, result });
    }) as unknown as typeof fetch;
    const problems = [{ project_id: 'pad-order', severity: 'warning', title: 'Agent chi nhánh mất liên lạc', tenant: 'KHO-CN173', signal: 'system_health/agent_offline', evidence: 'offline 3h', same_as: '' }];
    const client: OpsClient = { beta: { messages: { create: async () =>
      ({ stop_reason: 'end_turn', usage: { input_tokens: 100, output_tokens: 10 }, content: [{ type: 'text', text: JSON.stringify({ problems }) }] }) as OpsResponse } } };
    await createMute(ctxOf(env, OWNER), { project_id: 'pad-order', tenant: 'KHO-CN173', signal: 'system_health/agent_offline', reason: 'Máy tại quán đang tắt', hours: 48 }, T0);
    const report = await runSignalSweep(env, T0 + SIGNAL_SLOT_MS, client, consoleFetch);
    expect(report.judged).toBe(true);
    expect(report.filed).toHaveLength(1);
    expect(report.filed[0]).toMatchObject({ request: null, created: false });
    expect(report.filed[0]!.note).toMatch(/^muted by #/);
    expect(await incidentCount(env)).toBe(0);
  });

  it('is reachable as the MCP tool signal_mute', async () => {
    const env = testEnv();
    const ctx = ctxOf(env, AGENT);
    const call = async (args: Record<string, unknown>) => {
      const out = await callTool(env, ctx, 'signal_mute', args);
      expect(out.isError).toBeFalsy();
      return JSON.parse((out.content[0] as { text: string }).text) as unknown;
    };
    const created = await call({ action: 'create', project_id: 'pad-order', tenant: 'KHO-CN173', reason: 'Máy tại quán đang tắt', hours: 4 }) as { id: number };
    const listed = await call({ action: 'list', project_id: 'pad-order' }) as { id: number }[];
    expect(listed.map((m) => m.id)).toEqual([created.id]);
    const ended = await call({ action: 'end', mute_id: created.id }) as { ended_at: string };
    expect(ended.ended_at).not.toBe('');
    const refused = await callTool(env, ctxOf(env, PARTNER), 'signal_mute', { action: 'list' });
    expect(refused.isError).toBe(true);
  });
});
