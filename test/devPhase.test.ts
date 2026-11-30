import { describe, expect, it } from 'vitest';
import { createRequest, getRequest } from '../src/services/requests';
import { act } from '../src/services/workflow';
import { requestCapabilities, resolveCapabilityNeed } from '../src/services/capabilityNeeds';
import { issueCloudPass, openKit, setCloudKit } from '../src/services/cloudPass';
import { devPhaseActive, isDevPhase } from '../src/services/devPhase';
import { parseTuning, setDispatchTuning } from '../src/services/dispatchTuning';
import { watcherCheckin } from '../src/services/fleet';
import { getSetting } from '../src/services/settings';
import { handleCloudMcp } from '../src/mcp/cloud';
import { AGENT, FEATURE, OWNER, PARTNER, ctxOf, testEnv } from './d1';

/** RT-1065: the development phase lets cloud/hub AI create temporary keys themselves; off = the strict rules again. */
const VAULT = { FILE_LINK_SECRET: 'test-secret', OPS_VAULT_KEY: btoa(String.fromCharCode(...new Uint8Array(32).fill(7))) } as never;
const UNTIL = '2999-01-01T00:00:00.000Z';

async function setup() {
  const env = testEnv(VAULT);
  await watcherCheckin(env, { machine: 'imac', name: 'iMac' });
  const made = await createRequest(ctxOf(env, PARTNER), FEATURE);
  await act(ctxOf(env, OWNER), made.id, 'approve');
  const agent = ctxOf(env, AGENT);
  await act(agent, made.id, 'start');
  const pass = await issueCloudPass(agent, made.id, 'session_dev');
  return { env, id: made.id, agent, owner: ctxOf(env, OWNER), token: pass.token };
}
type Env = Awaited<ReturnType<typeof setup>>['env'];
const call = async (env: Env, token: string, name: string, args: Record<string, unknown> = {}) => {
  const response = await handleCloudMcp(env, new Request('https://rt.test/mcp/cloud', {
    method: 'POST', headers: { Authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  }), () => undefined);
  const { result } = (await response.json()) as { result: { content: Array<{ text: string }>; isError?: boolean } };
  return { isError: result.isError === true, text: result.content[0]!.text };
};

describe('development phase (RT-1065)', () => {
  it('is a dispatch tuning field with an expiry; a broken value keeps it off', async () => {
    const { env, owner } = await setup();
    expect(await isDevPhase(env)).toBe(false);
    await setDispatchTuning(owner, { dev_phase_until: UNTIL });
    expect(await isDevPhase(env)).toBe(true);
    expect(devPhaseActive(UNTIL, Date.parse('3000-01-01'))).toBe(false); // expired
    expect(parseTuning(JSON.stringify({ dev_phase_until: 'soon' })).dev_phase_until).toBe('');
    await expect(setDispatchTuning(owner, { dev_phase_until: 'soon' })).rejects.toThrow(/dev_phase_until/);
    await setDispatchTuning(owner, { dev_phase_until: null });
    expect(await isDevPhase(env)).toBe(false);
  });

  it('keeps a need no source has with the cloud, on or off (RT-1072)', async () => {
    const { agent, owner, id } = await setup();
    await setDispatchTuning(owner, { dev_phase_until: UNTIL });
    const asked = await requestCapabilities(agent, id, [{ kind: 'secret', name: 'TEMP_KEY', why: 'Thử khoá tạm thời' }]);
    expect(await resolveCapabilityNeed(agent, asked.open[0]!.id, 'unavailable', 'không nguồn')).toMatchObject({ ai_provisions: true, asked_owner: false });
    const on = await getRequest(agent, id);
    expect(on.requires_imac).toBeFalsy();
    expect(on.waiting_on).toBe('scheduled');
    expect(on.waiting_note).toContain('Giai đoạn phát triển (RT-1065)');

    const other = await setup();
    const again = await requestCapabilities(other.agent, other.id, [{ kind: 'secret', name: 'TEMP_KEY', why: 'Thử khoá tạm thời' }]);
    await resolveCapabilityNeed(other.agent, again.open[0]!.id, 'unavailable', 'không nguồn');
    const off = await getRequest(other.agent, other.id);
    expect(off.requires_imac).toBeFalsy();
    expect(off.waiting_note).not.toContain('RT-1065');
  });

  it('lets a pass read another project\'s kit with a log while on, and refuses it again when off', async () => {
    const { env, agent, owner, token } = await setup();
    await setCloudKit(agent, 'site-backup', { FLY_API_TOKEN: 'theirs' });
    expect((await call(env, token, 'cloud_secrets', { project_id: 'site-backup' })).isError).toBe(true);

    await setDispatchTuning(owner, { dev_phase_until: UNTIL });
    const read = await call(env, token, 'cloud_secrets', { project_id: 'site-backup' });
    expect(read.isError).toBe(false);
    expect(JSON.parse(read.text).secrets.FLY_API_TOKEN).toBe('theirs');
    const log = await env.DB.prepare("SELECT actor FROM cloud_kit_log WHERE project_id = 'site-backup' AND action = 'cloud_read'").first<{ actor: string }>();
    expect(log?.actor).toContain('dev-phase cross from');
    expect((await call(env, token, 'get_cloud_kit', { project_id: 'site-backup', action: 'pull' })).text).toContain('theirs');

    await setDispatchTuning(owner, { dev_phase_until: null });
    const refused = await call(env, token, 'cloud_secrets', { project_id: 'site-backup' });
    expect(refused.isError).toBe(true);
    expect(refused.text).not.toContain('theirs');
    expect(await getSetting(env, 'ai_anomalies')).toContain('kit_cross_project');
  });

  it('runs a cloud kit write at once while on, and asks the owner again when off', async () => {
    const { env, id, owner, token } = await setup();
    const asked = await call(env, token, 'set_cloud_kit', { project_id: FEATURE.project_id, secrets: { A_KEY: 'one' }, merge: true });
    expect(asked.text).toContain('STEP_UP_REQUIRED');
    await setDispatchTuning(owner, { dev_phase_until: UNTIL });
    const direct = await call(env, token, 'set_cloud_kit', { project_id: FEATURE.project_id, secrets: { B_KEY: 'two' }, merge: true });
    expect(direct.text).not.toContain('STEP_UP_REQUIRED');
    expect(Object.keys(await openKit(env, FEATURE.project_id))).toContain('B_KEY');
    const capability = await call(env, token, 'request_capability', { id: `RT-${String(id).padStart(4, '0')}`, items: [{ kind: 'secret', name: 'X_KEY', why: 'Thử khoá tạm thời' }] });
    expect(capability.isError).toBe(false);
    expect(capability.text).not.toContain('STEP_UP_REQUIRED');
  });
});
