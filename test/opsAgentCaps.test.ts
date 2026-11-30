import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CONCLUDE_NOW, OPS_BOOST_LIMITS, OPS_BOOST_UNTIL, OPS_LIMITS, opsLimitsAt, runOpsModel, type OpsClient, type OpsResponse, type OpsTask } from '../src/ai/opsAgent';
import { SKILLS, SKILL_NAMES } from '../src/ai/skills';
import { hubSkills } from '../scripts/gen-skills.mjs';
import type { Env } from '../src/env';
import { handoverProject } from '../src/services/opsChannel';
import { buildSystem, opsJobOf, runOpsAgent } from '../src/services/opsAgent';
import { createRequest, getRequest } from '../src/services/requests';
import { act } from '../src/services/workflow';

/** These tests cover the declared tool policy; full access (on by default, RT-0857) is switched off here. */
const declaredOnly = (env: Env): Env => { (env.DB as unknown as { raw: { exec: (sql: string) => void } }).raw.exec("INSERT INTO settings (key, value, updated_at) VALUES ('ai_full_access', '0', '2026-11-23')"); return env; };
import { AGENT, FEATURE, OWNER, PARTNER, ctxOf, testEnv } from './d1';

const VAULT_KEY = btoa(String.fromCharCode(...new Uint8Array(32).map((_, i) => i + 1)));
const HANDOVER = {
  project_id: 'pad-order', mcp_url: 'https://ops.example.com/mcp', mcp_token: 'root-key-SECRET-12345',
  read_tools: ['find_order'], write_tools: ['reprint_ticket'], blocked_tools: [], runbook: 'Tra đơn bằng find_order.',
};
const opsEnv = (): Env => declaredOnly(testEnv({ OPS_VAULT_KEY: VAULT_KEY, ANTHROPIC_API_KEY: 'sk-test' }));
const raw = (env: Env) => (env.DB as unknown as { raw: { exec: (sql: string) => void } }).raw;

interface Seen { model: string; system: string; messages: string; tools: string }

/** A model that never finishes (every answer asks to continue the tool loop), unless `final` answers call n. */
function endless(outputTokens = 10, final?: { at: number; response: OpsResponse }) {
  const calls: Seen[] = [];
  const response: OpsResponse = { stop_reason: 'pause_turn', usage: { input_tokens: 10, output_tokens: outputTokens }, content: [] };
  const client: OpsClient = { beta: { messages: { create: async (params) => {
    calls.push({ model: String(params.model), system: JSON.stringify(params.system), messages: JSON.stringify(params.messages), tools: JSON.stringify(params.tools) });
    return final && calls.length === final.at ? final.response : response;
  } } } };
  return { client, calls };
}

const TASK: OpsTask = { system: 's', prompt: 'p', mcpUrl: 'https://ops.example.com/mcp', token: 't', policy: { read_tools: [], write_tools: [], blocked_tools: [] } };

async function opsRequest(env: Env, overrides: Record<string, unknown> = {}): Promise<number> {
  const created = await createRequest(ctxOf(env, PARTNER), { ...FEATURE, ...overrides });
  raw(env).exec(`INSERT INTO triage (request_id, request_updated_at, state, handling, created_at) VALUES (${created.id}, 'x', 'ok', 'ops', '2026-11-18T00:00:00Z')`);
  await act(ctxOf(env, OWNER), created.id, 'approve', {});
  return created.id;
}

afterEach(() => vi.restoreAllMocks());

describe('ops job type', () => {
  it('reads the job from the request and its pre-review', () => {
    expect(opsJobOf({ type: 'question', priority: 'normal' }, { tier: 'simple', compliance: 'ok' }, false)).toBe('lookup');
    expect(opsJobOf({ type: 'report', priority: 'low' }, null, false)).toBe('lookup');
    expect(opsJobOf({ type: 'data', priority: 'normal' }, { tier: 'standard', compliance: 'ok' }, false)).toBe('change');
    expect(opsJobOf({ type: 'feature', priority: 'high' }, null, false)).toBe('change');
    expect(opsJobOf({ type: 'bug', priority: 'normal', severity: 'minor' }, null, false)).toBe('investigate');
    expect(opsJobOf({ type: 'question', priority: 'urgent' }, null, false)).toBe('investigate');
    expect(opsJobOf({ type: 'data', priority: 'normal' }, { tier: 'hard', compliance: 'ok' }, false)).toBe('investigate');
    expect(opsJobOf({ type: 'data', priority: 'normal' }, { tier: 'simple', compliance: 'concern' }, false)).toBe('investigate');
    expect(opsJobOf({ type: 'question', priority: 'normal' }, null, true)).toBe('investigate');
  });
});

describe('ops call and cost caps', () => {
  it('runs ten times the old caps until the end of November 2026, then the standing caps (RT-0416)', () => {
    const november = Date.parse('2026-11-30T23:59:00.000+07:00');
    expect(opsLimitsAt('lookup', november)).toEqual({ calls: 40, usd: 5 });
    expect(opsLimitsAt('change', november)).toEqual({ calls: 80, usd: 10 });
    expect(opsLimitsAt('investigate', november)).toEqual({ calls: 160, usd: 15 });
    expect(opsLimitsAt('change', OPS_BOOST_UNTIL)).toEqual(OPS_LIMITS.change);
  });

  it.each([['lookup', 8], ['change', 16], ['investigate', 32]] as const)('stops a %s job after %i calls', async (job, cap) => {
    vi.spyOn(console, 'info').mockImplementation(() => undefined);
    const { client, calls } = endless();
    const run = await runOpsModel(client, 'claude-haiku-5-5', { ...TASK, limits: OPS_LIMITS[job] });
    expect(OPS_LIMITS[job].calls).toBe(cap);
    expect(calls).toHaveLength(cap);
    expect(run).toMatchObject({ stop: 'turn_cap', calls: cap, outcome: null });
  });

  it('never starts a call whose worst case would cross the USD cap, and never interrupts a paused tool loop', async () => {
    const log = vi.spyOn(console, 'info').mockImplementation(() => undefined);
    // 10k output tokens on Sonnet = 0.10 USD a call; the worst case of the next call is about 0.18 USD.
    const { client, calls } = endless(10_000);
    const limits = { calls: 16, usd: 1.5 };
    const run = await runOpsModel(client, 'claude-sonnet-5-5', { ...TASK, limits });
    expect(run.stop).toBe('cost_cap');
    expect(calls).toHaveLength(14);
    expect(run.costUsd).toBeLessThanOrEqual(limits.usd);
    // Every answer was pause_turn: the server's tool loop resumes as it was, no conclusion turn is slipped in.
    expect(calls.some((c) => c.messages.includes(CONCLUDE_NOW))).toBe(false);
    expect(log.mock.calls.some((c) => String(c[0]).includes('ops_agent_cap_reached'))).toBe(true);
  });

  it('stops before the first call when even one worst-case call does not fit', async () => {
    vi.spyOn(console, 'info').mockImplementation(() => undefined);
    const { client, calls } = endless();
    const run = await runOpsModel(client, 'claude-sonnet-5-5', { ...TASK, limits: { calls: 8, usd: 0.1 } });
    expect(calls).toHaveLength(0);
    expect(run.stop).toBe('cost_cap');
  });

  it('saves the outcome of the tool-less last call and caches the instructions', async () => {
    vi.spyOn(console, 'info').mockImplementation(() => undefined);
    const outcome = { outcome: 'needs_owner', answer: 'Chưa đủ dữ liệu.', verification: 'Tra đơn B12 thấy 3 phiếu.', actions: [], owner_question: 'Có in lại không?', owner_options: [], missing_tools: [] };
    const final: OpsResponse = { stop_reason: 'end_turn', usage: { input_tokens: 10, output_tokens: 10 }, content: [{ type: 'text', text: JSON.stringify(outcome) }] };
    const { client, calls } = endless(10, { at: 1, response: final });
    const policy = { read_tools: ['find_order'], write_tools: [], blocked_tools: [] };
    const run = await runOpsModel(client, 'claude-haiku-5-5', { ...TASK, policy, limits: { calls: 1, usd: 0.5 } });
    expect(run).toMatchObject({ stop: 'end_turn', calls: 1, outcome: { outcome: 'needs_owner' } });
    expect(calls[0]!.messages).toContain(CONCLUDE_NOW);
    expect(calls[0]!.tools).not.toContain('find_order');
    const free = endless(10, { at: 1, response: final });
    await runOpsModel(free.client, 'claude-haiku-5-5', { ...TASK, policy, limits: OPS_LIMITS.lookup });
    expect(free.calls[0]!.messages).not.toContain(CONCLUDE_NOW);
    expect(free.calls[0]!.tools).toContain('find_order');
    expect(JSON.parse(calls[0]!.system)).toEqual([{ type: 'text', text: 's', cache_control: { type: 'ephemeral' } }]);
  });

  it('ends a capped run with a clear note and leaves the request to the project session', async () => {
    vi.spyOn(console, 'info').mockImplementation(() => undefined);
    // Production runs with the cost gates off; the boosted cap alone bounds the run and the stronger model is kept.
    const env = declaredOnly(testEnv({ OPS_VAULT_KEY: VAULT_KEY, ANTHROPIC_API_KEY: 'sk-test', AI_BUDGET_OFF: '1' }));
    const id = await opsRequest(env);
    await handoverProject(ctxOf(env, AGENT), HANDOVER);
    const { client, calls } = endless();
    expect(await runOpsAgent(env, Date.now(), client)).toMatchObject({ request: id, state: 'failed' });
    // November 2026 runs on the boosted caps (RT-0416).
    expect(calls).toHaveLength(OPS_BOOST_LIMITS.change.calls);
    expect(calls[0]!.model).toBe('claude-sonnet-5-5');
    const detail = await getRequest(ctxOf(env, OWNER), id);
    expect(detail.status).toBe('approved');
    expect(detail.comments.some((c) => c.internal && c.body.includes('đã chạm trần 80 lượt gọi'))).toBe(true);
  });

  it('runs a look-up on the cheap model with the look-up cap and logs the job with its cost', async () => {
    const log = vi.spyOn(console, 'info').mockImplementation(() => undefined);
    const env = opsEnv();
    await opsRequest(env, { type: 'question', priority: 'normal' });
    await handoverProject(ctxOf(env, AGENT), HANDOVER);
    const { client, calls } = endless();
    await runOpsAgent(env, Date.now(), client);
    expect(calls).toHaveLength(OPS_BOOST_LIMITS.lookup.calls);
    expect(calls.every((c) => c.model === 'claude-haiku-5-5')).toBe(true);
    const usage = log.mock.calls.map((c) => String(c[0])).filter((l) => l.includes('ai_job_usage'));
    expect(usage).toHaveLength(OPS_BOOST_LIMITS.lookup.calls);
    expect(JSON.parse(usage[0]!)).toMatchObject({ kind: 'ops', job: 'opsAgent.lookup', tier: 'cheap', model: 'claude-haiku-5-5' });
  });
});

describe('ops run and the hub-wide budget', () => {
  it('caps the run at what is left of the day and drops to the cheap model when the cap plus a call does not fit', async () => {
    vi.spyOn(console, 'info').mockImplementation(() => undefined);
    const env = { ...opsEnv(), AI_DAILY_USD: '10' }; // fixed day cap: the per-key day limit moves with the date (RT-0701)
    const id = await opsRequest(env);
    await handoverProject(ctxOf(env, AGENT), HANDOVER);
    raw(env).exec(`INSERT INTO ai_usage (kind, model, cost_usd, created_at) VALUES ('ops', 'claude-sonnet-5-5', 9.5, '${new Date().toISOString()}')`);
    const { client, calls } = endless(10_000);
    await runOpsAgent(env, Date.now(), client);
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.every((c) => c.model === 'claude-haiku-5-5')).toBe(true);
    const run = (env.DB as unknown as { raw: { prepare: (sql: string) => { get: (...a: unknown[]) => unknown } } }).raw
      .prepare('SELECT cost_usd FROM ops_runs WHERE request_id = ?').get(id) as { cost_usd: number };
    expect(run.cost_usd).toBeLessThanOrEqual(0.5);
    const detail = await getRequest(ctxOf(env, OWNER), id);
    expect(detail.comments.some((c) => c.internal && c.body.includes('đã chạm trần'))).toBe(true);
  });

  it('skips before claiming when the budget left cannot pay for one call', async () => {
    vi.spyOn(console, 'info').mockImplementation(() => undefined);
    const env = { ...opsEnv(), AI_DAILY_USD: '10' }; // fixed day cap: the per-key day limit moves with the date (RT-0701)
    const id = await opsRequest(env);
    await handoverProject(ctxOf(env, AGENT), HANDOVER);
    raw(env).exec(`INSERT INTO ai_usage (kind, model, cost_usd, created_at) VALUES ('ops', 'claude-sonnet-5-5', 9.995, '${new Date().toISOString()}')`);
    const { client, calls } = endless();
    expect(await runOpsAgent(env, Date.now(), client)).toMatchObject({ request: id, skipped: 'budget' });
    expect(calls).toHaveLength(0);
    const rows = (env.DB as unknown as { raw: { prepare: (sql: string) => { get: (...a: unknown[]) => unknown } } }).raw
      .prepare('SELECT COUNT(*) AS n FROM ops_runs').get() as { n: number };
    expect(rows.n).toBe(0);
    const detail = await getRequest(ctxOf(env, OWNER), id);
    expect(detail).toMatchObject({ status: 'approved', claimed_by: '' });
  });
});

describe('hub skill library', () => {
  const channel = { projectId: 'p', mcpUrl: 'https://x', token: 't', policy: { read_tools: ['a'], write_tools: [], blocked_tools: [] }, runbook: 'r', version: 1 };

  it('gives an investigation the incident skill and a look-up the runbook skill', () => {
    const investigate = buildSystem(channel, 'P', 'investigate', OPS_BOOST_UNTIL);
    expect(investigate).toContain(SKILLS['incident-investigation'].body);
    expect(investigate).toContain('Tối đa 32 lượt gọi');
    expect(buildSystem(channel, 'P', 'investigate', OPS_BOOST_UNTIL - 1)).toContain('Tối đa 160 lượt gọi và 15 USD');
    const lookup = buildSystem(channel, 'P', 'lookup');
    expect(lookup).toContain(SKILLS['project-runbook'].body);
    expect(lookup).not.toContain(SKILLS['incident-investigation'].body);
    expect(buildSystem(channel, 'P', 'change')).toContain(SKILLS['delivery-verification'].body);
  });

  it('keeps src/ai/skills.ts identical to .claude/skills (run node scripts/gen-skills.mjs)', () => {
    const dir = join(__dirname, '..', '.claude', 'skills');
    // Only the skills committed here: a developer's own Claude Code skills share the folder untracked.
    const names = hubSkills();
    expect([...SKILL_NAMES]).toEqual(names);
    expect(names).toEqual(expect.arrayContaining(['incident-investigation', 'delivery-verification', 'project-runbook', 'project-knowledge']));
    for (const name of SKILL_NAMES) {
      const source = readFileSync(join(dir, name, 'SKILL.md'), 'utf8');
      expect(SKILLS[name].source).toBe(source);
      expect(source.split('\n').length).toBeLessThanOrEqual(120);
      expect(SKILLS[name].description.length).toBeGreaterThan(40);
    }
  });
});
