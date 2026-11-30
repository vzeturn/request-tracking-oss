import { describe, expect, it } from 'vitest';
import { createRequest, getRequest } from '../src/services/requests';
import { act, addComment } from '../src/services/workflow';
import { addTask } from '../src/services/work';
import { checkCloudPass, cloudKitLog, cloudPassState, issueCloudPass, pullCloudKit, revokeCloudPass, setCloudKit } from '../src/services/cloudPass';
import { handleCloudMcp } from '../src/mcp/cloud';
import { getCustomer, saveCustomer } from '../src/services/customers';
import { AGENT, FEATURE, OWNER, PARTNER, ctxOf, testEnv } from './d1';

/** RT-0253: a cloud session works one request through a pass and keeps its progress current itself. */
async function setup() {
  const env = testEnv({ FILE_LINK_SECRET: 'test-secret', OPS_VAULT_KEY: btoa(String.fromCharCode(...new Uint8Array(32).fill(7))) } as never);
  const made = await createRequest(ctxOf(env, PARTNER), FEATURE);
  const other = await createRequest(ctxOf(env, PARTNER), { ...FEATURE, title: 'Một yêu cầu khác của đối tác' });
  await act(ctxOf(env, OWNER), made.id, 'approve');
  await act(ctxOf(env, OWNER), other.id, 'approve');
  return { env, id: made.id, otherId: other.id, agent: ctxOf(env, AGENT) };
}

const call = (env: ReturnType<typeof testEnv>, token: string, name: string, args: Record<string, unknown> = {}) =>
  handleCloudMcp(env, new Request('https://rt.test/mcp/cloud', {
    method: 'POST', headers: { Authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  }), () => undefined);

const textOf = async (response: Response) =>
  ((await response.json()) as { result: { content: Array<{ text: string }>; isError?: boolean } }).result;

describe('cloud pass', () => {
  it('lets the cloud session update its own request and stamps when it was last seen', async () => {
    const { env, id, agent } = await setup();
    const pass = await issueCloudPass(agent, id, 'session_abc');
    expect(pass.mcp_url).toBe('https://rt.test/mcp/cloud');
    expect((await cloudPassState(agent, id))?.last_seen_at).toBeNull();

    const added = await textOf(await call(env, pass.token, 'add_task', { id: `RT-${id}`, title: 'Sửa nhãn nút Lưu' }));
    expect(added.isError).toBeUndefined();
    const detail = await getRequest(ctxOf(env, OWNER), id);
    expect(detail.tasks.map((t) => t.title)).toContain('Sửa nhãn nút Lưu');
    expect(detail.tasks[0]!.created_by).toBe('AI (cloud)');
    expect((await cloudPassState(agent, id))?.last_seen_at).not.toBeNull();
  });

  it('carries the iMac\'s full authority on other requests, refuses only lane tools and a revoked or forged pass (RT-0451)', async () => {
    const { env, id, otherId, agent } = await setup();
    const pass = await issueCloudPass(agent, id, 'session_abc');
    const otherTask = (await addTask(agent, otherId, { title: 'Việc của yêu cầu khác' })).tasks[0]!;
    expect((await textOf(await call(env, pass.token, 'update_task', { task_id: otherTask.id, status: 'done' }))).isError).toBeUndefined();
    expect((await textOf(await call(env, pass.token, 'add_task', { id: String(otherId), title: 'Thêm từ phiên cloud' }))).isError).toBeUndefined();
    for (const name of ['log_work', 'claim_work', 'watcher_checkin', 'cloud_pass', 'delete_verifier']) {
      const refused = await textOf(await call(env, pass.token, name, { id: String(id) }));
      expect(refused.isError).toBe(true);
      expect(refused.content[0]!.text).toContain('not open to a cloud pass');
    }
    const upserted = await textOf(await call(env, pass.token, 'upsert_verifier', {
      partner_group: 4, name: 'rt1118-probe', project: 'dev-library', invocation: 'http',
      target: 'https://example.test/verify', evidence_kinds: ['log'],
    }));
    expect(upserted.content[0]!.text).not.toContain('not open to a cloud pass');
    const list = await (await handleCloudMcp(env, new Request('https://rt.test/mcp/cloud', {
      method: 'POST', headers: { Authorization: `Bearer ${pass.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    }), () => undefined)).json() as { result: { tools: Array<{ name: string }> } };
    const names = list.result.tools.map((tool) => tool.name);
    expect(names).toEqual(expect.arrayContaining(['set_cloud_kit', 'save_customer', 'handover_project', 'cloud_secrets', 'set_account_config']));
    expect(names).not.toContain('claim_work'); // RT-1625: owner mode opens the admin tools, the lane mechanics stay closed
    expect(names).not.toContain('log_work');
    expect((await call(env, `${pass.token}x`, 'get_request', { id: String(id) })).status).toBe(401);
    await revokeCloudPass(agent, id);
    expect((await call(env, pass.token, 'get_request', { id: String(id) })).status).toBe(401);
  });

  it('offers the read-only alert_list to a cloud pass and lists a project\'s active alerts (RT-0731)', async () => {
    const { env, id, agent } = await setup();
    const pass = await issueCloudPass(agent, id, 'session_abc');
    const list = await (await handleCloudMcp(env, new Request('https://rt.test/mcp/cloud', {
      method: 'POST', headers: { Authorization: `Bearer ${pass.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    }), () => undefined)).json() as { result: { tools: Array<{ name: string }> } };
    expect(list.result.tools.map((tool) => tool.name)).toContain('alert_list');
    const refused = await textOf(await call(env, pass.token, 'alert_list', {}));
    expect(refused.isError).toBe(true);
    const listed = await textOf(await call(env, pass.token, 'alert_list', { project: 'site-backup' }));
    expect(listed.isError).toBeUndefined();
    expect(JSON.parse(listed.content[0]!.text)).toMatchObject({ project: 'site-backup', active_total: 0, alerts: [] });
  });

  it('looks across projects, reads and comments on any request, and opens follow-ups elsewhere (RT-0416)', async () => {
    const { env, id, otherId, agent } = await setup();
    const pass = await issueCloudPass(agent, id, 'session_abc');
    expect((await textOf(await call(env, pass.token, 'get_request', { id: String(otherId) }))).isError).toBeUndefined();
    expect((await textOf(await call(env, pass.token, 'add_comment', { id: String(otherId), body: 'Phụ thuộc: cần phần này trước.' }))).isError).toBeUndefined();
    expect((await textOf(await call(env, pass.token, 'list_projects', {}))).isError).toBeUndefined();
    const created = await textOf(await call(env, pass.token, 'create_request', {
      project_id: 'site-backup', type: 'change', priority: 'normal', title: 'Việc phụ thuộc mở từ phiên cloud',
      description: 'Phiên cloud cần phần này ở dự án khác để làm tiếp yêu cầu của mình.',
    }));
    expect(created.isError).toBeUndefined();
    expect(JSON.parse(created.content[0]!.text)).toMatchObject({ project_id: 'site-backup', status: 'approved' });
  });

  it('hands over and briefs any project (RT-0296, RT-0451)', async () => {
    const { env, id, agent } = await setup();
    const pass = await issueCloudPass(agent, id, 'session_abc');
    const own = (await getRequest(ctxOf(env, OWNER), id)).project_id;
    const saved = await textOf(await call(env, pass.token, 'update_project_knowledge', { project_id: own, summary: 'Tóm tắt dự án mới' }));
    expect(saved.isError).toBeUndefined();
    const read = await textOf(await call(env, pass.token, 'get_project_knowledge', { project_id: own }));
    expect(read.content[0]!.text).toContain('Tóm tắt dự án mới');
    expect((await textOf(await call(env, pass.token, 'get_project_ops', { project_id: own }))).isError).toBeUndefined();
    expect((await textOf(await call(env, pass.token, 'update_project_knowledge', { project_id: 'site-backup', summary: 'Tóm tắt khác' }))).isError).toBeUndefined();
  });

  it('expires and is replaced by a new issue', async () => {
    const { env, id, agent } = await setup();
    const first = await issueCloudPass(agent, id, 'session_a');
    const second = await issueCloudPass(agent, id, 'session_b', Date.now() + 1000);
    await expect(checkCloudPass(env, first.token)).rejects.toThrow('Cloud pass');
    expect(await checkCloudPass(env, second.token)).toBe(id);
    await expect(checkCloudPass(env, second.token, Date.now() + 5 * 3600_000)).rejects.toThrow('Cloud pass');
  });

  it('hands the hub MCP Access service token to the pass only when the request-tracking kit holds one (RT-0781)', async () => {
    const { env, id, agent } = await setup();
    (env.DB as unknown as { raw: { exec(sql: string): void } }).raw.exec(
      `INSERT INTO projects (id, name, org, description, repo_path, cost_project_id, active, sort, created_at)
       VALUES ('request-tracking', 'Request Tracking', 'sr', '', '~/Projects/request-tracking', NULL, 1, 101, '2026-11-01T00:00:00.000Z')`);
    expect((await issueCloudPass(agent, id, 'session_a')).access).toBeUndefined();
    await setCloudKit(agent, 'request-tracking', { HUB_MCP_ACCESS_CLIENT_ID: 'id.access', HUB_MCP_ACCESS_CLIENT_SECRET: 'sec' }, Date.now(), true);
    const pass = await issueCloudPass(agent, id, 'session_b');
    expect(pass.access).toEqual({ client_id: 'id.access', client_secret: 'sec' });
    // A half-filled kit (id without secret) adds nothing.
    await setCloudKit(agent, 'request-tracking', { HUB_MCP_ACCESS_CLIENT_ID: 'id.access' });
    expect((await issueCloudPass(agent, id, 'session_c')).access).toBeUndefined();
  });

  it('hands the project kit, deploy keys included, to the pass holder and accepts ops and signing keys', async () => {
    const { env, id, agent } = await setup();
    expect(await setCloudKit(agent, 'pad-order', { OPS_ROOT_KEY: 'x', RELEASE_SIGNING_SEED: 'y' })).toEqual({ names: ['OPS_ROOT_KEY', 'RELEASE_SIGNING_SEED'] });
    await expect(setCloudKit(agent, 'pad-order', { BIG: 'x'.repeat(70 * 1024) })).rejects.toThrow('64 KB');
    await expect(setCloudKit(agent, 'pad-order', { 'bad-name': 'x' })).rejects.toThrow('upper snake case');
    expect(await setCloudKit(agent, 'pad-order', { STAGING_DB_URL: 'postgres://s', FLY_API_TOKEN: 'm' })).toEqual({ names: ['FLY_API_TOKEN', 'STAGING_DB_URL'] });
    expect(await setCloudKit(agent, 'pad-order', { GH_TOKEN: 'g', FLY_API_TOKEN: 'n' }, Date.now(), true))
      .toEqual({ names: ['FLY_API_TOKEN', 'GH_TOKEN', 'STAGING_DB_URL'] });
    expect(await setCloudKit(agent, 'pad-order', { STAGING_DB_URL: 'postgres://s', FLY_API_TOKEN: 'm' })).toEqual({ names: ['FLY_API_TOKEN', 'STAGING_DB_URL'] });
    const pass = await issueCloudPass(agent, id, 'session_abc');
    expect(pass.secret_names).toEqual(['FLY_API_TOKEN', 'STAGING_DB_URL']);
    const secrets = JSON.parse((await textOf(await call(env, pass.token, 'cloud_secrets'))).content[0]!.text);
    expect(secrets).toEqual({ secrets: { STAGING_DB_URL: 'postgres://s', FLY_API_TOKEN: 'm' } });
    // The ops channel's Access service token is for the hub alone (RT-0609): never handed to the session.
    await setCloudKit(agent, 'pad-order', { OPS_PAD_ORDER_CF_ACCESS_CLIENT_ID: 'cf-id', OPS_PAD_ORDER_CF_ACCESS_CLIENT_SECRET: 'cf-secret' }, Date.now(), true);
    const hidden = (await textOf(await call(env, pass.token, 'cloud_secrets'))).content[0]!.text;
    expect(JSON.parse(hidden)).toEqual({ secrets: { STAGING_DB_URL: 'postgres://s', FLY_API_TOKEN: 'm' } });
    expect(hidden).not.toContain('cf-secret');
    await expect(issueCloudPass(ctxOf(env, PARTNER), id, 's')).rejects.toThrow();
    await addComment(agent, id, { body: 'ok' });
  });

  it('is the primary key source: rotate in, drop the org token, pull back to the iMac, log names only (RT-0308)', async () => {
    const { env, id, agent } = await setup();
    await setCloudKit(agent, 'pad-order', { FLY_ORG_TOKEN: 'org', FLY_API_TOKEN: 'old', GH_TOKEN: 'g' });
    expect(await setCloudKit(agent, 'pad-order', { FLY_API_TOKEN: 'new' }, Date.now(), false, ['FLY_ORG_TOKEN']))
      .toEqual({ names: ['FLY_API_TOKEN', 'GH_TOKEN'] });
    expect((await pullCloudKit(agent, 'pad-order', ['FLY_API_TOKEN'])).secrets).toEqual({ FLY_API_TOKEN: 'new' });
    expect((await pullCloudKit(ctxOf(env, OWNER), 'pad-order')).secrets).toEqual({ FLY_API_TOKEN: 'new', GH_TOKEN: 'g' });
    const opsAgent = ctxOf(env, { kind: 'agent', id: 'system:ops', name: 'Trợ lý vận hành', source: 'mcp' } as never);
    await expect(pullCloudKit(opsAgent, 'pad-order')).rejects.toThrow('owner, the iMac or a cloud session');
    await expect(pullCloudKit(ctxOf(env, PARTNER), 'pad-order')).rejects.toThrow();
    const pass = await issueCloudPass(agent, id, 'session_abc');
    await call(env, pass.token, 'cloud_secrets');
    const { names, log } = await cloudKitLog(agent, 'pad-order');
    expect(names).toEqual(['FLY_API_TOKEN', 'GH_TOKEN']);
    expect(log.map((entry) => entry.action)).toEqual(['cloud_read', 'pull', 'pull', 'merge', 'replace']);
    expect(log[3]).toMatchObject({ names: ['FLY_API_TOKEN', 'FLY_ORG_TOKEN'], actor: 'agent:imac' });
    expect(JSON.stringify(log)).not.toContain('new');
  });

  it('lets a pass read the files of any request and logs each read on that request (RT-0417, RT-0451)', async () => {
    const { env, id, otherId, agent } = await setup();
    const raw = (env.DB as unknown as { raw: { exec(sql: string): void; prepare(sql: string): { all(...a: unknown[]): unknown[] } } }).raw;
    const put = async (key: string, request: number, draft = 0) => {
      await env.FILES.put(`k/${key}`, new TextEncoder().encode(`hello-${key}`).buffer as ArrayBuffer);
      raw.exec(`INSERT INTO attachments (id, request_id, comment_id, draft, filename, content_type, size, r2_key, uploaded_by, created_at)
        VALUES ('${key}', ${request}, NULL, ${draft}, '${key}.txt', 'text/plain', 12, 'k/${key}', 'p', '2026-11-18T01:00:00Z')`);
    };
    await put('mine', id);
    await put('theirs', otherId);
    await put('draft', id, 1);
    const pass = await issueCloudPass(agent, id, 'session_abc');
    const list = await (await handleCloudMcp(env, new Request('https://rt.test/mcp/cloud', {
      method: 'POST', headers: { Authorization: `Bearer ${pass.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    }), () => undefined)).json() as { result: { tools: Array<{ name: string }> } };
    expect(list.result.tools.map((tool) => tool.name)).toContain('get_attachment');

    const own = await textOf(await call(env, pass.token, 'get_attachment', { attachment_id: 'mine' }));
    expect(own.isError).toBeUndefined();
    expect(own.content[0]!.text).toContain('hello-mine');
    const theirs = await textOf(await call(env, pass.token, 'get_attachment', { attachment_id: 'theirs' }));
    expect(theirs.content[0]!.text).toContain('hello-theirs');
    const events = raw.prepare("SELECT request_id, actor, detail FROM events WHERE kind = 'attachment_read' ORDER BY id").all();
    expect(events).toEqual([
      { request_id: id, actor: 'AI (cloud)', detail: 'mine.txt (mine)' },
      { request_id: otherId, actor: 'AI (cloud)', detail: 'theirs.txt (theirs)' },
    ]);
    expect((await textOf(await call(env, pass.token, 'get_attachment', { attachment_id: 'nope' }))).isError).toBe(true);
  });

  it('reads, edits and links the customer registry (RT-0443, RT-0451)', async () => {
    const { env, id, agent } = await setup();
    await saveCustomer(agent, { id: 'pearl-nha-trang', name: 'Pearl Nha Trang', org: 'acme' });
    const pass = await issueCloudPass(agent, id, 'session_abc');

    const found = await textOf(await call(env, pass.token, 'list_customers', { query: 'pearl' }));
    expect(found.isError).toBeUndefined();
    expect(found.content[0]!.text).toContain('pearl-nha-trang');
    expect((await textOf(await call(env, pass.token, 'get_customer', { id: 'pearl-nha-trang' }))).isError).toBeUndefined();

    const linked = await textOf(await call(env, pass.token, 'link_customer_tenant', {
      customer_id: 'pearl-nha-trang', project_id: FEATURE.project_id, tenant_id: 'pearl-nha-trang', tenant_name: 'Pearl Nha Trang',
    }));
    expect(linked.isError).toBeUndefined();
    expect((await getCustomer(agent, { id: 'pearl-nha-trang' })).links).toHaveLength(1);

    const elsewhere = await textOf(await call(env, pass.token, 'link_customer_tenant', {
      customer_id: 'pearl-nha-trang', project_id: 'another-project', tenant_id: 'x',
    }));
    expect(elsewhere.isError).toBe(true); // an unknown project, not a refusal
    expect((await textOf(await call(env, pass.token, 'save_customer', { id: 'new-one', name: 'New One', org: 'acme' }))).isError).toBeUndefined();
  });
});
