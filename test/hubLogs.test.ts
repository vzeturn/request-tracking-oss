import { describe, expect, it } from 'vitest';
import { runSignalSweep, SIGNAL_SLOT_MS } from '../src/services/signalSweep';
import { createMute } from '../src/services/signalMutes';
import { callTool } from '../src/mcp/tools';
import { AGENT, PARTNER, ctxOf, testEnv } from './d1';

const T0 = Date.parse('2026-11-22T03:00:00Z');
const read = async (env: ReturnType<typeof testEnv>, actor: typeof AGENT, name: string, args: Record<string, unknown> = {}) => {
  const out = await callTool(env, ctxOf(env, actor), name, args);
  return { isError: out.isError, body: out.isError ? null : JSON.parse((out.content[0] as { text: string }).text) as any };
};

describe('hub logs for AI assistants (RT-0795)', () => {
  it('deploy_log shows the running version and remembers a new one once', async () => {
    const env = testEnv({ CF_VERSION_METADATA: { id: 'v-1', tag: 'rt-0795', timestamp: '2026-11-23T08:00:00Z' } } as never);
    const first = await read(env, AGENT, 'deploy_log');
    expect(first.body.current).toEqual({ version_id: 'v-1', tag: 'rt-0795', uploaded_at: '2026-11-23T08:00:00Z' });
    expect(first.body.history).toHaveLength(1);
    expect((await read(env, AGENT, 'deploy_log')).body.history).toHaveLength(1);
    (env as unknown as Record<string, unknown>).CF_VERSION_METADATA = { id: 'v-2', timestamp: '2026-11-23T09:00:00Z' };
    const third = await read(env, AGENT, 'deploy_log');
    expect(third.body.history.map((h: { version_id: string }) => h.version_id)).toEqual(['v-2', 'v-1']);
  });

  it('deploy_log without version metadata says so and is refused to partners', async () => {
    const env = testEnv();
    expect((await read(env, AGENT, 'deploy_log')).body.current).toBeNull();
    expect((await read(env, PARTNER, 'deploy_log')).isError).toBe(true);
    expect((await read(env, PARTNER, 'signal_sweep_log')).isError).toBe(true);
  });

  it('signal_sweep_log lists recorded sweeps and the mutes with their hits', async () => {
    const env = testEnv();
    await runSignalSweep(env, T0, null);
    await runSignalSweep(env, T0 + SIGNAL_SLOT_MS, null);
    const mute = await createMute(ctxOf(env, AGENT), { project_id: 'pad-order', tenant: 'KHO-CN173', reason: 'Máy tại quán tắt', hours: 4 });
    const out = await read(env, AGENT, 'signal_sweep_log', { limit: 5 });
    expect(out.body.sweeps).toHaveLength(2);
    expect(out.body.sweeps[0].at).toBe(new Date(T0 + SIGNAL_SLOT_MS).toISOString());
    expect(out.body.mutes[0]).toMatchObject({ id: mute.id, tenant: 'KHO-CN173', state: 'active', hits: 0 });
  });
});

describe('sweep log keeps why a project was unreachable (RT-1136)', () => {
  it('records the redacted error of an unreachable console and the log leg result', async () => {
    const { recordSweep } = await import('../src/services/hubLogs');
    const env = testEnv();
    await recordSweep(env, T0, { read: [], unreachable: ['sea-pms'], errors: { 'sea-pms': 'HTTP 502' }, judged: false, filed: [], logs: { apps: ['acme-pms-cloudtest'], skipped: [] } });
    const body = (await read(env, AGENT, 'signal_sweep_log', { project_id: 'sea-pms' })).body;
    expect(body.sweeps[0]).toMatchObject({ unreachable: ['sea-pms'], errors: { 'sea-pms': 'HTTP 502' }, log_apps: ['acme-pms-cloudtest'] });
    const other = (await read(env, AGENT, 'signal_sweep_log', { project_id: 'pad-order' })).body;
    expect(other.sweeps[0].errors).toEqual({});
  });
});

describe('hub logs on the inspection console (RT-0795)', () => {
  it('offers both tools to the AI assistants and answers them', async () => {
    const { INSPECT_TOOLS, callInspectTool } = await import('../src/mcp/inspect');
    expect(INSPECT_TOOLS.map((t) => t.name)).toEqual(expect.arrayContaining(['deploy_log', 'signal_sweep_log']));
    const env = testEnv({ CF_VERSION_METADATA: { id: 'v-9', timestamp: '2026-11-23T10:00:00Z' } } as never);
    await runSignalSweep(env, T0, null);
    const body = (r: unknown) => JSON.parse((r as { content: { text: string }[] }).content[0]!.text);
    expect(body(await callInspectTool(env, 'deploy_log', {})).current.version_id).toBe('v-9');
    expect(body(await callInspectTool(env, 'signal_sweep_log', {})).sweeps).toHaveLength(1);
  });
});
