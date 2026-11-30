import { describe, expect, it } from 'vitest';
import type { Env } from '../src/env';
import { INSPECT_TOOLS, callInspectTool, handleInspect } from '../src/mcp/inspect';
import { createRequest } from '../src/services/requests';
import { act } from '../src/services/workflow';
import { FEATURE, OWNER, PARTNER, ctxOf, testEnv } from './d1';

const raw = (env: Env) => (env.DB as unknown as { raw: { exec: (sql: string) => void } }).raw;
const TOOLS = ['request_timeline', 'ai_runs', 'recent_triage', 'delivery_files', 'read_file', 'test_results', 'delivery_checks', 'role_screenshot', 'voice_screenshot', 'page_screenshot', 'list_requests', 'list_projects', 'push_status', 'live_latency', 'documents_screenshot', 'project_tenants', 'console_hosts', 'console_screenshot', 'console_probe', 'access_config', 'chat_screenshot', 'test_cases', 'chat_limits', 'chat_source', 'saved_view_check', 'fault_screenshot', 'repo_file', 'repo_changes', 'repo_tree', 'repo_search', 'alert_list', 'deploy_log', 'signal_sweep_log', 'get_project_map', 'tool_policy', 'partner_agent_audit', 'partner_gateway_probe'];
const body = (result: unknown) => JSON.parse((result as { content: { text: string }[] }).content[0].text);

describe('read-only inspection console (RT-0180)', () => {
  it('lists the latest triage across requests with suggestion, current values and later edits (RT-0272)', async () => {
    const env = testEnv();
    const first = await createRequest(ctxOf(env, PARTNER), FEATURE);
    const second = await createRequest(ctxOf(env, PARTNER), FEATURE);
    const now = new Date().toISOString();
    raw(env).exec(`INSERT INTO triage (request_id, request_updated_at, state, attempts, model, suggested_type, suggested_priority, created_at)
      VALUES (${first.id}, 'a', 'ok', 1, 'claude-haiku-5-5', 'bug', 'high', '${now}')`);
    raw(env).exec(`INSERT INTO triage (request_id, request_updated_at, state, attempts, model, suggested_type, created_at)
      VALUES (${second.id}, 'b', 'ok', 1, 'claude-haiku-5-5', '${FEATURE.type}', '${now}')`);
    raw(env).exec(`INSERT INTO events (request_id, actor, actor_kind, kind, detail, created_at)
      VALUES (${first.id}, 'Owner', 'owner', 'content_edited', 'type, priority', '${now}')`);
    const result = body(await callInspectTool(env, 'recent_triage', { limit: 5 }));
    expect(result.requests.map((r: { code: string }) => r.code)).toEqual([second.id, first.id].map((n) => `RT-${String(n).padStart(4, '0')}`));
    expect(result.requests[0]).toMatchObject({ suggested: { type: FEATURE.type }, held: true, edits: [] });
    expect(result.requests[1]).toMatchObject({ suggested: { type: 'bug', priority: 'high' }, held: false });
    expect(result.requests[1].edits[0]).toMatchObject({ kind: 'content_edited', actor_kind: 'owner' });
    const none = body(await callInspectTool(env, 'recent_triage', { project: 'no-such-project' }));
    expect(none.requests).toEqual([]);
  });

  it('offers exactly the read tools', () => {
    expect(INSPECT_TOOLS.map((tool) => tool.name)).toEqual(TOOLS);
  });

  it('returns a request\'s live state and its timeline, oldest first', async () => {
    const env = testEnv();
    const created = await createRequest(ctxOf(env, PARTNER), FEATURE);
    await act(ctxOf(env, OWNER), created.id, 'approve', {});
    const result = body(await callInspectTool(env, 'request_timeline', { id: `RT-${String(created.id).padStart(4, '0')}` }));
    expect(result.request.status).toBe('approved');
    expect(result.request).toMatchObject({ type: FEATURE.type, tenant_id: '', tenant_name: '' }); // RT-0290
    const kinds = result.events.map((event: { kind: string }) => event.kind);
    expect(kinds.indexOf('created')).toBeLessThan(kinds.indexOf('action:approve'));
  });

  it('returns the pre-review runs with cost and error, the month\'s spend and the limits', async () => {
    const env = testEnv();
    const created = await createRequest(ctxOf(env, PARTNER), FEATURE);
    const now = new Date().toISOString();
    raw(env).exec(`INSERT INTO triage (request_id, request_updated_at, state, attempts, model, cost_usd, error, created_at)
      VALUES (${created.id}, 'x', 'failed', 3, 'claude-haiku-5-5', 0.0021, 'overloaded', '${now}')`);
    raw(env).exec(`INSERT INTO triage (request_id, request_updated_at, state, attempts, model, suggested_type, suggested_priority, suggested_severity, cost_usd, created_at)
      VALUES (${created.id}, 'y', 'ok', 1, 'claude-haiku-5-5', 'bug', 'high', 'major', 0, '${now}')`);
    raw(env).exec(`INSERT INTO ai_usage (kind, model, cost_usd, created_at) VALUES ('triage', 'claude-haiku-5-5', 0.0021, '${now}')`);
    const result = body(await callInspectTool(env, 'ai_runs', { id: String(created.id) }));
    expect(result.runs).toHaveLength(2);
    expect(result.runs[0]).toMatchObject({ state: 'failed', attempts: 3, error: 'overloaded', cost_usd: 0.0021 });
    expect(result.runs[1]).toMatchObject({ suggested_type: 'bug', suggested_priority: 'high', suggested_severity: 'major' }); // RT-0290
    expect(result.request).toMatchObject({ type: FEATURE.type, priority: FEATURE.priority, tenant_id: '' });
    expect(result.month_spend.by_kind).toEqual([{ kind: 'triage', calls: 1, cost_usd: 0.0021 }]);
    expect(result.limits).toMatchObject({ max_readings_per_request: 3, max_attempts_per_reading: 3, max_question_rounds: 2 });
  });

  it('refuses any other tool and unknown requests', async () => {
    const env = testEnv();
    expect(body(await callInspectTool(env, 'deliver', { id: '1' })).code).toBe('UNKNOWN_TOOL');
    expect(body(await callInspectTool(env, 'request_timeline', { id: '999' })).code).toBe('NOT_FOUND');
  });

  it('speaks MCP: tools/list lists only the read tools', async () => {
    const env = testEnv();
    const response = await handleInspect(env, new Request('https://rt.test/mcp/inspect', {
      method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    }));
    const reply = await response.json() as { result: { tools: { name: string }[] } };
    expect(reply.result.tools.map((tool) => tool.name)).toEqual(TOOLS);
  });
});
