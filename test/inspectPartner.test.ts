import { describe, expect, it } from 'vitest';
import type { Env } from '../src/env';
import { INSPECT_TOOLS, callInspectTool } from '../src/mcp/inspect';
import { handlePartnerMcp } from '../src/mcp/partner';
import { PROBE_DAILY_MAX, mintPartnerKey, revokePartnerKey } from '../src/services/partnerKeys';
import { createRequest } from '../src/services/requests';
import { FEATURE, OWNER, PARTNER, ctxOf, testEnv } from './d1';

/** RT-0585: the inspection console reads the partner gateway's audit and limits, and probes /mcp/partner live. */

type Raw = { exec: (sql: string) => void; prepare: (sql: string) => { all: (...a: unknown[]) => unknown[] } };
const raw = (env: Env): Raw => (env.DB as unknown as { raw: Raw }).raw;
const body = (result: unknown) => JSON.parse((result as { content: { text: string }[] }).content[0]!.text);
const isError = (result: unknown) => (result as { isError?: boolean }).isError === true;
const reads = (env: Env) => raw(env).prepare('SELECT request_id, tool FROM inspect_reads ORDER BY id').all();

const SR_PROJECT = `INSERT INTO projects (id, name, org, description, repo_path, cost_project_id, active, sort, created_at)
  VALUES ('sr-tool', 'SR Tool', 'sr', '', NULL, NULL, 1, 9, '2026-11-01T00:00:00.000Z')`;

async function setup(withSr = true) {
  const env = testEnv();
  if (withSr) raw(env).exec(`INSERT OR IGNORE INTO orgs (id, name, discord_channel_id, created_at) VALUES ('sr', 'SR', NULL, '2026-11-01T00:00:00.000Z'); ${SR_PROJECT}`);
  const acmeReq = await createRequest(ctxOf(env, PARTNER), FEATURE);
  const srReq = withSr ? await createRequest(ctxOf(env, OWNER), { ...FEATURE, project_id: 'sr-tool', title: 'Việc nội bộ của SR để thử' }) : null;
  const acme = await mintPartnerKey(ctxOf(env, OWNER), { org: 'acme', label: 'Acme ops agent' });
  return { env, acmeId: acmeReq.id, srId: srReq?.id ?? null, acme };
}

const callDoor = (env: Env, key: string, name: string, args: Record<string, unknown>) =>
  handlePartnerMcp(env, new Request('https://rt.test/mcp/partner', {
    method: 'POST', headers: { Authorization: `Bearer ${key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  }), () => undefined);

describe('partner_agent_audit', () => {
  it('is offered by the inspection console', () => {
    expect(INSPECT_TOOLS.map((tool) => tool.name)).toEqual(expect.arrayContaining(['partner_agent_audit', 'partner_gateway_probe']));
  });

  it('puts the summary first, then limits, keys without secrets and the newest audit rows; logs the read', async () => {
    const { env, acmeId, acme } = await setup();
    await callDoor(env, acme.key, 'get_request', { id: `RT-${String(acmeId).padStart(4, '0')}` });
    await callDoor(env, acme.key, 'get_request', { id: 'RT-9999' });
    const result = await callInspectTool(env, 'partner_agent_audit', {});
    expect(isError(result)).toBe(false);
    const text = (result as { content: { text: string }[] }).content[0]!.text;
    expect(Object.keys(JSON.parse(text))).toEqual(['summary', 'limits', 'keys', 'audit']);
    const view = body(result);
    expect(view.summary).toMatchObject({ window_rows: 2, window_by_outcome: { ok: 1, NOT_FOUND: 1 }, keys: 1, active_keys: 1 });
    expect(view.limits.defaults).toEqual({ per_hour: 120, per_day: 1000, creates_per_day: 30 });
    expect(view.limits.refused_rate_limited).toMatchObject({ http: 429, jsonrpc: -32029, header: 'Retry-After' });
    expect(view.keys[0]).toMatchObject({ id: acme.key_id, org: 'acme', per_hour: 120, calls_today: 2, calls_this_hour: 2, state: 'active', minted_by: 'owner' });
    expect(view.keys[0]).not.toHaveProperty('key_hash');
    expect(view.keys[0]).not.toHaveProperty('created_by');
    expect(text).not.toContain(acme.key.slice(13));
    expect(text).not.toContain(OWNER.id);
    expect(view.audit[0]).toMatchObject({ key_id: acme.key_id, org: 'acme', tool: 'get_request', request_id: 9999, outcome: 'NOT_FOUND' });
    expect(reads(env)).toEqual([{ request_id: 0, tool: 'partner_agent_audit' }]);
  });

  it('filters by organisation, key and outcome, shows revoked keys and refuses malformed filters', async () => {
    const { env, acmeId, acme } = await setup();
    await callDoor(env, acme.key, 'get_request', { id: `RT-${String(acmeId).padStart(4, '0')}` });
    await callDoor(env, acme.key, 'get_request', { id: 'RT-9999' });
    await revokePartnerKey(ctxOf(env, OWNER), acme.key_id);
    const notFound = body(await callInspectTool(env, 'partner_agent_audit', { org: 'acme', key_id: acme.key_id, outcome: 'NOT_FOUND', limit: 5 }));
    expect(notFound.audit).toHaveLength(1);
    expect(notFound.keys[0]).toMatchObject({ state: 'revoked' });
    expect(notFound.summary.filter).toEqual({ org: 'acme', key_id: acme.key_id, outcome: 'NOT_FOUND', limit: 5 });
    expect(body(await callInspectTool(env, 'partner_agent_audit', { org: 'beta' })).audit).toEqual([]);
    for (const bad of [{ org: "acme' OR 1=1" }, { key_id: 'short' }, { outcome: 'ok; DROP' }]) {
      const refused = await callInspectTool(env, 'partner_agent_audit', bad);
      expect(isError(refused)).toBe(true);
      expect(body(refused).code).toBe('INVALID');
    }
  });
});

describe('partner_gateway_probe', () => {
  it('passes every check with a self-revoked key of the owner organisation and returns no request content', async () => {
    const { env, srId, acmeId } = await setup();
    const result = await callInspectTool(env, 'partner_gateway_probe', {});
    const report = body(result);
    expect(report.failed).toEqual([]);
    expect(report.verdict).toBe('pass');
    expect(isError(result)).toBe(false);
    expect(report.checks.map((c: { name: string }) => c.name)).toEqual([
      'no_key_refused', 'unknown_key_refused', 'tools_list_with_key', 'own_org_request_read', 'other_org_request_refused', 'revoked_key_refused',
    ]);
    expect(report.tools).toEqual(['list_projects', 'create_request', 'list_requests', 'get_request', 'add_comment', 'answer_question', 'confirm_delivery']);
    const text = (result as { content: { text: string }[] }).content[0]!.text;
    expect(text).not.toContain('Việc nội bộ của SR');
    expect(text).not.toMatch(/pak_[a-z0-9]{8}_[0-9a-f]{64}/);
    const key = raw(env).prepare('SELECT org, created_by, revoked_at, expires_at FROM partner_agent_keys WHERE id = ?').all(report.key.id)[0] as Record<string, string>;
    expect(key).toMatchObject({ org: 'sr', created_by: 'inspect:probe' });
    expect(key.revoked_at).toBeTruthy();
    expect(Date.parse(key.expires_at) - Date.now()).toBeLessThanOrEqual(10 * 60_000);
    expect(report.audit.map((row: { tool: string; request_id: number | null; outcome: string }) => [row.tool, row.request_id, row.outcome])).toEqual([
      ['get_request', srId, 'ok'], ['get_request', acmeId, 'NOT_FOUND'], ['(auth)', null, 'AUTH_REVOKED'],
    ]);
    expect(reads(env)).toEqual([{ request_id: 0, tool: 'partner_gateway_probe' }]);
  });

  it('reports fail, never pass, when there is no other organisation\'s request to try', async () => {
    const { env } = await setup();
    raw(env).exec("UPDATE projects SET org = 'sr'");
    const report = body(await callInspectTool(env, 'partner_gateway_probe', {}));
    expect(report.verdict).toBe('fail');
    expect(report.failed).toEqual(['other_org_request_refused']);
  });

  it('refuses a probe over the daily cap without minting a key', async () => {
    const { env } = await setup();
    const today = new Date().toISOString();
    for (let i = 0; i < PROBE_DAILY_MAX; i++) {
      raw(env).exec(`INSERT INTO partner_agent_keys (id, org, label, key_hash, created_by, created_at, revoked_at)
        VALUES ('p${String(i).padStart(7, '0')}', 'sr', 'old probe', 'h${i}', 'inspect:probe', '${today}', '${today}')`);
    }
    const result = await callInspectTool(env, 'partner_gateway_probe', {});
    expect(isError(result)).toBe(true);
    expect(body(result)).toMatchObject({ verdict: 'not_run', code: 'RATE_LIMITED' });
    const count = raw(env).prepare("SELECT COUNT(*) AS n FROM partner_agent_keys WHERE created_by = 'inspect:probe'").all()[0] as { n: number };
    expect(count.n).toBe(PROBE_DAILY_MAX);
  });
});
