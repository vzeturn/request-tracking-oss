import { describe, expect, it } from 'vitest';
import { createRequest, getRequest } from '../src/services/requests';
import { act, setWaiting } from '../src/services/workflow';
import { countCall, listPartnerKeys, mintPartnerKey, partnerAudit, revokePartnerKey, verifyPartnerKey } from '../src/services/partnerKeys';
import { RATE_LIMITED, UNAUTHORIZED, handlePartnerMcp } from '../src/mcp/partner';
import { TOOLS, callTool } from '../src/mcp/tools';
import { AGENT, FEATURE, OWNER, PARTNER, ctxOf, testEnv } from './d1';

/** RT-0523: a partner organisation's own AI agent talks to the hub over /mcp/partner. */
type Env = ReturnType<typeof testEnv>;
const raw = (env: Env) => (env.DB as unknown as { raw: { exec: (sql: string) => void; prepare: (sql: string) => { all: (...a: unknown[]) => unknown[] } } }).raw;

async function setup() {
  const env = testEnv();
  // A second partner organisation with its own project and request.
  raw(env).exec(`INSERT INTO orgs (id, name, discord_channel_id, created_at) VALUES ('beta', 'Beta Co', NULL, '2026-11-01T00:00:00.000Z');
    INSERT INTO projects (id, name, org, description, repo_path, cost_project_id, active, sort, created_at)
    VALUES ('beta-app', 'Beta App', 'beta', '', NULL, NULL, 1, 5, '2026-11-01T00:00:00.000Z')`);
  const betaPartner = { kind: 'partner' as const, id: 'x@beta.vn', name: 'X (Beta)', source: 'web' as const, org: 'beta' };
  const acmeReq = await createRequest(ctxOf(env, PARTNER), FEATURE);
  const betaReq = await createRequest(ctxOf(env, betaPartner), { ...FEATURE, project_id: 'beta-app', title: 'Yêu cầu riêng của tổ chức Beta' });
  const owner = ctxOf(env, OWNER);
  const acme = await mintPartnerKey(owner, { org: 'acme', label: 'Acme ops agent' });
  const beta = await mintPartnerKey(owner, { org: 'beta', label: 'Beta agent' });
  return { env, owner, acmeId: acmeReq.id, betaId: betaReq.id, acme, beta };
}

const post = (env: Env, key: string, body: unknown) =>
  handlePartnerMcp(env, new Request('https://rt.test/mcp/partner', {
    method: 'POST', headers: { Authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body: JSON.stringify(body),
  }), () => undefined);
const call = (env: Env, key: string, name: string, args: Record<string, unknown> = {}) =>
  post(env, key, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
type ToolResult = { content: Array<{ text: string }>; isError?: boolean };
const result = async (response: Response): Promise<ToolResult> => ((await response.json()) as { result: ToolResult }).result;
const data = async <T = Record<string, unknown>>(response: Response): Promise<T> => JSON.parse((await result(response)).content[0]!.text) as T;
const auditRows = (env: Env) => raw(env).prepare('SELECT * FROM partner_agent_audit ORDER BY id').all() as Array<Record<string, unknown>>;

describe('partner agent keys', () => {
  it('mints a random pak_ key shown once, stores only its SHA-256, and lists keys without secrets', async () => {
    const { env, acme, owner } = await setup();
    expect(acme.key).toMatch(/^pak_[a-z0-9]{8}_[0-9a-f]{64}$/);
    const stored = raw(env).prepare('SELECT * FROM partner_agent_keys WHERE id = ?').all(acme.key_id)[0] as Record<string, unknown>;
    expect(JSON.stringify(stored)).not.toContain(acme.key.slice(13));
    const expected = [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(acme.key)))]
      .map((b) => b.toString(16).padStart(2, '0')).join('');
    expect(stored.key_hash).toBe(expected);
    const listed = await listPartnerKeys(owner, 'acme');
    expect(listed).toHaveLength(1);
    expect(JSON.stringify(listed)).not.toContain(acme.key.slice(13));
    expect(listed[0]).toMatchObject({ org: 'acme', per_hour: 120, per_day: 1000, creates_per_day: 30, revoked_at: null });
  });

  it('lets only the owner or the iMac mint and revoke, and only staff list or read the audit', async () => {
    const { env, acme } = await setup();
    await expect(mintPartnerKey(ctxOf(env, PARTNER), { org: 'acme', label: 'x agent' })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    const cloud = ctxOf(env, { kind: 'agent', id: 'agent:cloud', name: 'AI (cloud)', source: 'mcp' });
    await expect(mintPartnerKey(cloud, { org: 'acme', label: 'x agent' })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(revokePartnerKey(ctxOf(env, PARTNER), acme.key_id)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(listPartnerKeys(ctxOf(env, PARTNER))).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(partnerAudit(ctxOf(env, PARTNER), {})).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(mintPartnerKey(ctxOf(env, AGENT), { org: 'nope', label: 'x agent' })).rejects.toMatchObject({ code: 'INVALID' });
    await expect(mintPartnerKey(ctxOf(env, AGENT), { org: 'acme', label: 'x agent', limits: { per_hour: 0 } })).rejects.toMatchObject({ code: 'INVALID' });
  });

  it('lets a cloud session mint only a one-day key for the owner\'s own org, and revoke keys (RT-0593)', async () => {
    const { env, acme } = await setup();
    const cloud = ctxOf(env, { kind: 'agent', id: 'agent:cloud', name: 'AI (cloud)', source: 'mcp' });
    await expect(mintPartnerKey(cloud, { org: 'sr', label: 'verify agent' })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(mintPartnerKey(cloud, { org: 'sr', label: 'verify agent', expires_days: 2 })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(mintPartnerKey(cloud, { org: 'acme', label: 'verify agent', expires_days: 1 })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    const other = ctxOf(env, { kind: 'agent', id: 'agent:ops', name: 'AI (ops)', source: 'mcp' });
    await expect(mintPartnerKey(other, { org: 'sr', label: 'verify agent', expires_days: 1 })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(mintPartnerKey(cloud, { org: 'sr', label: 'verify agent', expires_days: '1' })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(mintPartnerKey(cloud, { org: 'sr', label: 'verify agent', expires_days: null })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(mintPartnerKey(other, { org: 'nope', label: 'verify agent', expires_days: 1 })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    const minted = await mintPartnerKey(cloud, { org: ' SR ', label: 'verify agent', expires_days: 1, limits: { per_hour: 5000 } });
    expect(minted.record).toMatchObject({ org: 'sr', created_by: 'agent:cloud', per_hour: 120 });
    expect(Date.parse(minted.record.expires_at ?? '') - Date.now()).toBeLessThanOrEqual(86_400_000);
    expect((await revokePartnerKey(cloud, minted.key_id)).revoked_at).toBeTruthy();
    expect((await revokePartnerKey(cloud, acme.key_id)).revoked_at).toBeTruthy();
    await expect(revokePartnerKey(other, acme.key_id)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(revokePartnerKey(ctxOf(env, PARTNER), minted.key_id)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(revokePartnerKey(ctxOf(env, { kind: 'viewer', id: 'v@acme.example', name: 'V', source: 'web', org: 'acme' }), minted.key_id)).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  it('owner MCP tools mint (key once), list, revoke and read the audit', async () => {
    const env = testEnv();
    for (const name of ['partner_agent_key_create', 'partner_agent_key_list', 'partner_agent_key_revoke', 'partner_agent_audit']) {
      expect(TOOLS.some((t) => t.name === name)).toBe(true);
    }
    const agent = ctxOf(env, AGENT);
    const made = JSON.parse((await callTool(env, agent, 'partner_agent_key_create', { org: 'acme', label: 'Acme ops agent', expires_days: 30, limits: { per_hour: 5 } })).content[0]!.text);
    expect(made.key).toMatch(/^pak_/);
    expect(made.record).toMatchObject({ per_hour: 5, per_day: 1000 });
    expect(Date.parse(made.record.expires_at)).toBeGreaterThan(Date.now() + 29 * 86_400_000);
    const listed = (await callTool(env, agent, 'partner_agent_key_list', {})).content[0]!.text;
    expect(listed).not.toContain(made.key);
    expect((await callTool(env, agent, 'partner_agent_key_revoke', { key_id: made.key_id })).isError).toBeUndefined();
    expect((await post(env, made.key, { jsonrpc: '2.0', id: 1, method: 'tools/list' })).status).toBe(401);
    const audit = JSON.parse((await callTool(env, agent, 'partner_agent_audit', { key_id: made.key_id })).content[0]!.text);
    expect(audit[0]).toMatchObject({ outcome: 'AUTH_REVOKED', key_id: made.key_id });
  });
});

describe('/mcp/partner door', () => {
  it('refuses a missing, unknown, revoked or expired key with a bare 401 JSON-RPC error', async () => {
    const { env, owner, acme } = await setup();
    const expiring = await mintPartnerKey(owner, { org: 'acme', label: 'short agent', expires_days: 1 }, Date.now() - 2 * 86_400_000);
    await revokePartnerKey(owner, acme.key_id);
    const forged = `pak_${acme.key_id}_${'0'.repeat(64)}`;
    for (const key of ['', 'nonsense', forged, acme.key, expiring.key]) {
      const response = await call(env, key, 'list_requests');
      expect(response.status).toBe(401);
      expect(await response.json()).toEqual({ jsonrpc: '2.0', id: null, error: { code: UNAUTHORIZED, message: 'Unauthorized' } });
    }
    await expect(verifyPartnerKey(env, expiring.key)).rejects.toMatchObject({ reason: 'expired' });
    const outcomes = auditRows(env).map((r) => `${r.key_id}:${r.outcome}`);
    expect(outcomes).toEqual([`${acme.key_id}:AUTH_REVOKED`, `${expiring.key_id}:AUTH_EXPIRED`]);
  });

  it('runs as a partner Actor of the key\'s org: creates, lists, reads and comments on its own requests', async () => {
    const { env, owner, acme, acmeId } = await setup();
    const tools = ((await (await post(env, acme.key, { jsonrpc: '2.0', id: 1, method: 'tools/list' })).json()) as { result: { tools: Array<{ name: string }> } }).result.tools;
    expect(tools.map((t) => t.name).sort()).toEqual(['add_comment', 'answer_question', 'confirm_delivery', 'create_request', 'get_request', 'list_projects', 'list_requests']);

    expect((await data<Array<{ id: string }>>(await call(env, acme.key, 'list_projects'))).map((p) => p.id)).toEqual(['pad-order']);
    const made = await data<{ id: number; status: string }>(await call(env, acme.key, 'create_request', { ...FEATURE, title: 'Agent Acme gửi yêu cầu in phiếu' }));
    expect(made.status).toBe('submitted');
    const stored = await getRequest(ctxOf(env, OWNER), made.id);
    expect(stored.requester_email).toBe(`partner-agent:${acme.key_id}`);
    expect(stored.requester_name).toBe('Agent Acme');

    const listed = await data<Array<{ id: number }>>(await call(env, acme.key, 'list_requests'));
    expect(listed.map((r) => r.id).sort()).toEqual([acmeId, made.id].sort());
    await act(owner, acmeId, 'approve');
    const commented = await data<{ comments: Array<{ author: string; body: string }> }>(await call(env, acme.key, 'add_comment', { id: `RT-${acmeId}`, body: 'Agent hỏi tiến độ' }));
    expect(commented.comments.at(-1)).toMatchObject({ author: 'Agent Acme', body: 'Agent hỏi tiến độ' });
    const audit = auditRows(env).filter((r) => r.tool === 'create_request');
    expect(audit[0]).toMatchObject({ org: 'acme', outcome: 'ok', request_id: made.id, key_id: acme.key_id });
    expect(JSON.stringify(auditRows(env))).not.toContain('Agent hỏi tiến độ');
  });

  it('cannot list, read, comment, answer or accept on another organisation\'s request', async () => {
    const { env, owner, acme, betaId } = await setup();
    await act(owner, betaId, 'request_info', { note: 'Cho biết thêm thông tin máy in' });
    const listed = await data<Array<{ id: number }>>(await call(env, acme.key, 'list_requests'));
    expect(listed.map((r) => r.id)).not.toContain(betaId);
    expect(await data<unknown[]>(await call(env, acme.key, 'list_requests', { project_id: 'beta-app' }))).toEqual([]);
    for (const [name, args] of [
      ['get_request', { id: String(betaId) }], ['add_comment', { id: String(betaId), body: 'xâm nhập' }],
      ['answer_question', { id: String(betaId), answer: 'Trả lời hộ' }], ['confirm_delivery', { id: String(betaId) }],
    ] as const) {
      const r = await result(await call(env, acme.key, name, args));
      expect(r.isError).toBe(true);
      expect(r.content[0]!.text).toMatch(/^NOT_FOUND:/);
      expect(r.content[0]!.text).not.toContain('Yêu cầu riêng của tổ chức Beta');
    }
    const creating = await result(await call(env, acme.key, 'create_request', { ...FEATURE, project_id: 'beta-app' }));
    expect(creating.isError).toBe(true);
    expect((await getRequest(owner, betaId)).comments.filter((c) => c.author === 'Agent Acme')).toHaveLength(0);
    expect((await getRequest(owner, betaId)).status).toBe('needs_info');
  });

  it('answers a needs_info round and an option question, and accepts a delivery as a partner person may', async () => {
    const { env, owner, acme, acmeId } = await setup();
    await act(owner, acmeId, 'request_info', { note: 'Máy in nào cần phiếu món?' });
    const answered = await data<{ status: string }>(await call(env, acme.key, 'answer_question', { id: String(acmeId), answer: 'Máy in bếp nóng' }));
    expect(answered.status).toBe('submitted');

    await act(owner, acmeId, 'approve');
    const agent = ctxOf(env, AGENT);
    await act(agent, acmeId, 'start');
    await setWaiting(agent, acmeId, { waiting_on: 'partner', note: 'Chọn khổ giấy', options: ['58mm', '80mm'] });
    const seen = await data<{ open_question: { options: string[] } | null }>(await call(env, acme.key, 'get_request', { id: String(acmeId) }));
    expect(seen.open_question?.options).toEqual(['58mm', '80mm']);
    await call(env, acme.key, 'answer_question', { id: String(acmeId), option_index: 1 });
    const after = await getRequest(owner, acmeId);
    expect(after.comments.at(-1)?.body).toBe('Chọn: 80mm');
    expect(after.waiting_on).not.toBe('partner');

    // Not delivered yet: accept is refused by the workflow RULES.
    expect((await result(await call(env, acme.key, 'confirm_delivery', { id: String(acmeId) }))).content[0]!.text).toMatch(/^WRONG_STATUS:/);
    await act(agent, acmeId, 'deliver', { note: 'Đã làm xong phiếu món', solution: 'Thêm phiếu món', result: 'In đúng 3 phiếu món' });
    const delivered = await data<{ delivery: { solution: string } | null }>(await call(env, acme.key, 'get_request', { id: String(acmeId) }));
    expect(delivered.delivery?.solution).toBe('Thêm phiếu món');
    const accepted = await data<{ status: string }>(await call(env, acme.key, 'confirm_delivery', { id: String(acmeId) }));
    expect(accepted.status).toBe('accepted');
  });

  it('refuses tools outside the whitelist (owner tools included) and audits the refusal', async () => {
    const { env, acme, acmeId } = await setup();
    for (const name of ['approve', 'partner_agent_key_create', 'deliver', 'list_orgs']) {
      const r = await result(await call(env, acme.key, name, { id: String(acmeId), org: 'acme', label: 'x agent' }));
      expect(r.isError).toBe(true);
      expect(r.content[0]!.text).toMatch(/^FORBIDDEN:/);
    }
    expect(auditRows(env).filter((r) => r.outcome === 'UNKNOWN_TOOL')).toHaveLength(4);
    expect((await listPartnerKeys(ctxOf(env, OWNER)))).toHaveLength(2);
  });
});

describe('partner agent rate limits', () => {
  it('refuses calls over the hourly limit with Retry-After and audits RATE_LIMITED', async () => {
    const { env, owner } = await setup();
    const small = await mintPartnerKey(owner, { org: 'acme', label: 'tight agent', limits: { per_hour: 2 } });
    expect((await call(env, small.key, 'list_projects')).status).toBe(200);
    expect((await call(env, small.key, 'list_projects')).status).toBe(200);
    const over = await call(env, small.key, 'list_projects');
    expect(over.status).toBe(429);
    const retry = Number(over.headers.get('Retry-After'));
    expect(retry).toBeGreaterThan(0);
    expect(retry).toBeLessThanOrEqual(3600);
    const body = (await over.json()) as { error: { code: number; data: { retry_after: number; window: string } } };
    expect(body.error).toMatchObject({ code: RATE_LIMITED, data: { window: 'hour', retry_after: retry } });
    expect(auditRows(env).at(-1)).toMatchObject({ key_id: small.key_id, outcome: 'RATE_LIMITED', tool: 'list_projects' });
  });

  it('counts ping against the limit and answers a null or non-object message with Invalid Request, not a 500', async () => {
    const { env, owner } = await setup();
    const small = await mintPartnerKey(owner, { org: 'acme', label: 'ping agent', limits: { per_hour: 1 } });
    expect((await post(env, small.key, { jsonrpc: '2.0', id: 1, method: 'ping' })).status).toBe(200);
    expect((await post(env, small.key, { jsonrpc: '2.0', id: 2, method: 'ping' })).status).toBe(429);
    const nul = await post(env, small.key, null);
    expect(nul.status).toBe(200);
    expect(((await nul.json()) as { error: { code: number } }).error.code).toBe(-32600);
    const batch = await post(env, small.key, [null, 5]);
    expect(batch.status).toBe(200);
    expect(((await batch.json()) as { error: { code: number } }[]).map((r) => r.error.code)).toEqual([-32600, -32600]);
  });

  it('caps calls per day and new requests per day, and a new window opens again', async () => {
    const { env, owner } = await setup();
    const daily = await mintPartnerKey(owner, { org: 'acme', label: 'daily agent', limits: { per_day: 2 } });
    const now = Date.parse('2026-11-21T10:00:00.000Z');
    expect(await countCall(env, daily.record, false, now)).toBeNull();
    expect(await countCall(env, daily.record, false, now + 3_600_000)).toBeNull();
    expect(await countCall(env, daily.record, false, now + 7_200_000)).toMatchObject({ window: 'day', limit: 2, retry_after: 12 * 3600 });
    expect(await countCall(env, daily.record, false, now + 86_400_000)).toBeNull();

    const creator = await mintPartnerKey(owner, { org: 'acme', label: 'creator agent', limits: { creates_per_day: 1 } });
    const first = await call(env, creator.key, 'create_request', { ...FEATURE, title: 'Yêu cầu thứ nhất từ agent' });
    expect((await result(first)).isError).toBeUndefined();
    const second = await call(env, creator.key, 'create_request', { ...FEATURE, title: 'Yêu cầu thứ hai từ agent' });
    expect(second.status).toBe(429);
    expect(((await second.json()) as { error: { data: { window: string } } }).error.data.window).toBe('creates');
    // Reading is still allowed once creations are capped.
    expect((await call(env, creator.key, 'list_requests')).status).toBe(200);
  });

  it('counts concurrent calls atomically: exactly the limit gets through', async () => {
    const { env, owner } = await setup();
    const key = await mintPartnerKey(owner, { org: 'acme', label: 'burst agent', limits: { per_hour: 5 } });
    const now = Date.parse('2026-11-21T10:00:00.000Z');
    const outcomes = await Promise.all(Array.from({ length: 12 }, () => countCall(env, key.record, false, now)));
    expect(outcomes.filter((o) => o === null)).toHaveLength(5);
  });
});
