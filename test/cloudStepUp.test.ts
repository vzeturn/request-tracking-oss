import { describe, expect, it } from 'vitest';
import { createRequest, getRequest } from '../src/services/requests';
import { act, addComment, answerOption } from '../src/services/workflow';
import { issueCloudPass, openKit, setCloudKit } from '../src/services/cloudPass';
import { describeCall, needsStepUp, parseStepUpAnswer, releaseStepUpWaits } from '../src/services/cloudStepUp';
import { APPROVER } from '../src/services/autoApprove';
import { getSetting } from '../src/services/settings';
import { handleCloudMcp } from '../src/mcp/cloud';
import { AGENT, FEATURE, OWNER, PARTNER, ctxOf, testEnv } from './d1';

/** RT-0514: a cloud pass reads only its own project's kit; policy, kit and handover writes need the owner's one tap. */
async function setup() {
  const env = testEnv({ FILE_LINK_SECRET: 'test-secret', OPS_VAULT_KEY: btoa(String.fromCharCode(...new Uint8Array(32).fill(7))) } as never);
  const made = await createRequest(ctxOf(env, PARTNER), FEATURE);
  await act(ctxOf(env, OWNER), made.id, 'approve');
  const agent = ctxOf(env, AGENT);
  await act(agent, made.id, 'start');
  const pass = await issueCloudPass(agent, made.id, 'session_abc');
  return { env, id: made.id, agent, token: pass.token };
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
const stepUpId = (text: string): number => Number(/"step_up_id":(\d+)/.exec(text)?.[1]);

describe('cloud pass scope (RT-0514)', () => {
  it('reads only its own project\'s kit, through cloud_secrets and get_cloud_kit alike', async () => {
    const { env, agent, token } = await setup();
    await setCloudKit(agent, FEATURE.project_id, { FLY_API_TOKEN: 'mine' });
    await setCloudKit(agent, 'site-backup', { FLY_API_TOKEN: 'theirs' });

    const own = await call(env, token, 'cloud_secrets');
    expect(JSON.parse(own.text)).toEqual({ secrets: { FLY_API_TOKEN: 'mine' } });
    expect(JSON.parse((await call(env, token, 'cloud_secrets', { project_id: FEATURE.project_id })).text).secrets.FLY_API_TOKEN).toBe('mine');

    const other = await call(env, token, 'cloud_secrets', { project_id: 'site-backup' });
    expect(other.isError).toBe(true);
    expect(other.text).toContain('only its own project');
    expect(other.text).not.toContain('theirs');

    const pulled = await call(env, token, 'get_cloud_kit', { project_id: 'site-backup', action: 'pull' });
    expect(pulled.isError).toBe(true);
    expect(pulled.text).not.toContain('theirs');
    expect(await getSetting(env, 'ai_anomalies')).toContain('kit_cross_project'); // the refused pull is recorded too
    expect((await call(env, token, 'get_cloud_kit', { project_id: FEATURE.project_id, action: 'pull' })).text).toContain('mine');
    expect((await call(env, token, 'get_cloud_kit', { project_id: 'site-backup' })).isError).toBe(false); // names-only log stays open
  });

  it('asks the owner before writing a kit, runs the confirmed call once, and ignores a non-owner "tap"', async () => {
    const { env, id, agent, token } = await setup();
    const args = { project_id: 'site-backup', secrets: { GH_TOKEN: 'ghp_value' }, merge: true };
    const asked = await call(env, token, 'set_cloud_kit', args);
    expect(asked.isError).toBe(true);
    expect(asked.text).toContain('STEP_UP_REQUIRED');
    expect(asked.text).not.toContain('ghp_value');
    const stepId = stepUpId(asked.text);
    expect(await openKit(env, 'site-backup')).toEqual({});

    const waiting = await getRequest(ctxOf(env, OWNER), id);
    expect(waiting.waiting_on).toBe('owner');
    expect(waiting.waiting_options).toEqual([`Cho phép #${stepId}: ghi kit khoá (site-backup)`, `Từ chối #${stepId}`]);
    expect(waiting.waiting_note).toContain('GH_TOKEN');
    expect(waiting.waiting_note).not.toContain('ghp_value');

    // The same call again does not ask twice.
    expect(stepUpId((await call(env, token, 'set_cloud_kit', args)).text)).toBe(stepId);

    expect((await call(env, token, 'run_step_up', { step_up_id: stepId })).text).toContain('STEP_UP_PENDING');
    // The session (or anyone but the owner) writing the answer does not confirm it.
    await addComment(agent, id, { body: `Chọn: Cho phép #${stepId}: ghi kit khoá (site-backup)` });
    expect((await call(env, token, 'run_step_up', { step_up_id: stepId })).text).toContain('STEP_UP_PENDING');

    await answerOption(ctxOf(env, OWNER), id, 0);
    const ran = await call(env, token, 'run_step_up', { step_up_id: stepId });
    expect(ran.isError).toBe(false);
    expect(await openKit(env, 'site-backup')).toEqual({ GH_TOKEN: 'ghp_value' });
    expect((await call(env, token, 'run_step_up', { step_up_id: stepId })).text).toContain('STEP_UP_USED');

    const raw = (env.DB as unknown as { raw: { prepare(sql: string): { all(...a: unknown[]): Array<{ kind: string; detail: string }> } } }).raw;
    const events = raw.prepare("SELECT kind, detail FROM events WHERE kind LIKE 'step_up_%' ORDER BY id").all();
    expect(events.map((event) => event.kind)).toEqual(['step_up_asked', 'step_up_used']);
    expect(JSON.stringify(events)).not.toContain('ghp_value');
  });

  it('stops a policy change the owner refuses; reading the policy and a brief-only handover stay free', async () => {
    const { env, id, token } = await setup();
    const read = await call(env, token, 'set_approval_policy', { project_id: FEATURE.project_id });
    expect(read.text).not.toContain('STEP_UP');
    const before = JSON.parse(read.text) as { enabled: boolean; max_hours: number };

    const asked = await call(env, token, 'set_approval_policy', { project_id: FEATURE.project_id, enabled: !before.enabled, max_hours: 40 });
    expect(asked.text).toContain('STEP_UP_REQUIRED');
    const stepId = stepUpId(asked.text);
    await answerOption(ctxOf(env, OWNER), id, 1);
    expect((await call(env, token, 'run_step_up', { step_up_id: stepId })).text).toContain('STEP_UP_DENIED');
    expect((await call(env, token, 'run_step_up', { step_up_id: stepId })).text).toContain('STEP_UP_DENIED');
    const policy = JSON.parse((await call(env, token, 'set_approval_policy', { project_id: FEATURE.project_id })).text);
    expect({ enabled: policy.enabled, max_hours: policy.max_hours }).toEqual({ enabled: before.enabled, max_hours: before.max_hours });

    const brief = await call(env, token, 'handover_project', { project_id: FEATURE.project_id, summary: 'Tóm tắt mới', changes: 'Xong việc' });
    expect(brief.text).not.toContain('STEP_UP');
  });

  it('gates a console handover and a capability request; a step-up of another request is not found', async () => {
    const { env, id, token } = await setup();
    const handover = await call(env, token, 'handover_project', {
      project_id: FEATURE.project_id, mcp_url: 'https://ops.example.test/mcp', mcp_token: 'root-secret', write_tools: ['refund'],
    });
    expect(handover.text).toContain('STEP_UP_REQUIRED');
    expect(handover.text).not.toContain('root-secret');
    expect(handover.text).toContain('ops.example.test');
    const capability = await call(env, token, 'request_capability', {
      id: `RT-${id}`, items: [{ kind: 'secret', name: 'FLY_API_TOKEN_OTHER', why: 'deploy' }],
    });
    expect(capability.text).toContain('STEP_UP_REQUIRED');
    expect(stepUpId(capability.text)).toBe(stepUpId(handover.text) + 1);
    expect((await call(env, token, 'run_step_up', { step_up_id: 9999 })).text).toContain('NOT_FOUND');
  });
});

describe('owner answers naming step-up ids (RT-0666)', () => {
  it('confirms two step-ups with one combined answer, and no one but the owner can give it', async () => {
    const { env, id, agent, token } = await setup();
    const first = stepUpId((await call(env, token, 'set_cloud_kit', { project_id: 'site-backup', secrets: { A_KEY: 'a' } })).text);
    const second = stepUpId((await call(env, token, 'set_cloud_kit', { project_id: 'site-backup', secrets: { B_KEY: 'b' }, merge: true })).text);
    const waiting = await getRequest(ctxOf(env, OWNER), id);
    expect(waiting.waiting_options).toEqual([
      `Cho phép #${second}: ghi kit khoá (site-backup)`, `Cho phép #${first} và #${second}`, `Từ chối #${second}`, `Từ chối #${first} và #${second}`,
    ]);

    const combined = `Chọn: Cho phép #${second} và #${first}`;
    await addComment(agent, id, { body: combined });
    await addComment(ctxOf(env, PARTNER), id, { body: combined });
    await addComment(ctxOf(env, APPROVER), id, { body: combined });
    await addComment(ctxOf(env, OWNER), id, { body: `Cho phép #${first} nhưng chưa #${second}` });
    for (const step of [first, second]) {
      expect((await call(env, token, 'run_step_up', { step_up_id: step })).text).toContain('STEP_UP_PENDING');
    }

    await addComment(ctxOf(env, OWNER), id, { body: combined });
    for (const step of [first, second]) expect((await call(env, token, 'run_step_up', { step_up_id: step })).isError).toBe(false);
    expect(await openKit(env, 'site-backup')).toEqual({ A_KEY: 'a', B_KEY: 'b' });
  });

  it('takes the combined option tap and a typed one-id answer; a refusal names only its own ids', async () => {
    const { env, id, token } = await setup();
    const first = stepUpId((await call(env, token, 'set_cloud_kit', { project_id: 'site-backup', secrets: { A_KEY: 'a' } })).text);
    const second = stepUpId((await call(env, token, 'set_cloud_kit', { project_id: 'site-backup', secrets: { B_KEY: 'b' }, merge: true })).text);
    await answerOption(ctxOf(env, OWNER), id, 3); // "Từ chối #first và #second"
    expect((await call(env, token, 'run_step_up', { step_up_id: first })).text).toContain('STEP_UP_DENIED');
    expect((await call(env, token, 'run_step_up', { step_up_id: second })).text).toContain('STEP_UP_DENIED');

    const third = stepUpId((await call(env, token, 'set_cloud_kit', { project_id: 'site-backup', secrets: { C_KEY: 'c' } })).text);
    await addComment(ctxOf(env, OWNER), id, { body: `Cho phép #${third}` });
    expect((await call(env, token, 'run_step_up', { step_up_id: third })).isError).toBe(false);
    expect(await openKit(env, 'site-backup')).toEqual({ C_KEY: 'c' });
  });

  it('parses only the strict answer shape', () => {
    expect(parseStepUpAnswer('Chọn: Cho phép #22 và #12')).toEqual({ decision: 'allow', ids: [22, 12] });
    expect(parseStepUpAnswer('Cho phép #7: ghi kit khoá (p)')).toEqual({ decision: 'allow', ids: [7] });
    expect(parseStepUpAnswer('Từ chối #3, #4')).toEqual({ decision: 'deny', ids: [3, 4] });
    expect(parseStepUpAnswer('Chọn: Duyệt deploy')).toBeNull();
    expect(parseStepUpAnswer('Không cho phép #7')).toBeNull();
    expect(parseStepUpAnswer('Cho phép #7 nhưng không #8')).toBeNull();
    expect(parseStepUpAnswer('Cho phép #7x')).toBeNull();
  });
});

describe('needsStepUp / describeCall', () => {
  it('gates exactly the access-widening calls', () => {
    expect(needsStepUp('set_cloud_kit', { project_id: 'p', secrets: {} })).toBe(true);
    expect(needsStepUp('request_capability', { id: 'RT-1', items: [] })).toBe(true);
    expect(needsStepUp('set_approval_policy', { project_id: 'p' })).toBe(false);
    expect(needsStepUp('set_approval_policy', { project_id: 'p', enabled: false })).toBe(true);
    expect(needsStepUp('handover_project', { project_id: 'p', summary: 's', changes: 'c' })).toBe(false);
    for (const field of ['mcp_url', 'mcp_token', 'read_tools', 'write_tools', 'blocked_tools', 'runbook']) {
      expect(needsStepUp('handover_project', { project_id: 'p', [field]: field.endsWith('tools') ? [] : 'x' })).toBe(true);
    }
    expect(needsStepUp('add_task', { id: 'RT-1' })).toBe(false);
  });

  it('never shows a key value to the owner', () => {
    const text = describeCall('set_cloud_kit', 'p', { secrets: { A_KEY: 'v4lue', B_KEY: 'x' }, remove: ['OLD'] });
    expect(text).toBe('ghi kit khoá dự án p: thêm/thay A_KEY, B_KEY; xoá OLD');
    expect(describeCall('handover_project', 'p', { mcp_token: 'secret', mcp_url: 'https://h.test/mcp' })).not.toContain('secret');
    expect(describeCall('request_capability', 'p', { id: 'RT-0001', items: [{ kind: 'secret', name: 'FLY_API_TOKEN_X', why: 'deploy' }] }))
      .toContain('FLY_API_TOKEN_X');
  });
});

describe('owner mode (RT-0712)', () => {
  it('runs a kit write at once and releases a request already parked on a step-up', async () => {
    const { env, id, agent, token } = await setup();
    const parked = await call(env, token, 'set_cloud_kit', { project_id: FEATURE.project_id, secrets: { A_KEY: 'one' }, merge: true });
    expect(parked.text).toContain('STEP_UP_REQUIRED');
    expect((await getRequest(agent, id)).waiting_on).toBe('owner');
    await env.DB.prepare("INSERT INTO settings (key, value, updated_at) VALUES ('ai_owner_mode_until', '2999-01-01T00:00:00.000Z', '')").run();
    expect(await releaseStepUpWaits(agent)).toBe(1);
    expect((await getRequest(agent, id)).waiting_on).toBe('scheduled');
    const direct = await call(env, token, 'set_cloud_kit', { project_id: FEATURE.project_id, secrets: { B_KEY: 'two' }, merge: true });
    expect(direct.text).not.toContain('STEP_UP_REQUIRED');
    expect(Object.keys(await openKit(env, FEATURE.project_id))).toContain('B_KEY');
  });
});
