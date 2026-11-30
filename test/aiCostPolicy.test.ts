import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '../src/env';
import { callTool } from '../src/mcp/tools';
import {
  SETTING_AI_COST_POLICY, applyCostPolicy, capOpus, classStats, parseCostPolicy, proneClassOf, raiseEffort, setAiCostPolicy,
} from '../src/services/aiCostPolicy';
import { checkWork, precheckNote, precheckWake, type WorkProbe } from '../src/services/wakePrecheck';
import { wakeOne } from '../src/services/dispatchCoordinator';
import { fireStandby } from '../src/services/cloudDispatch';
import { wakeDecisions } from '../src/services/wakeDecisionLog';
import { createRequest } from '../src/services/requests';
import { setSetting } from '../src/services/settings';
import { act } from '../src/services/workflow';
import type { WorkRoute } from '../src/services/workRouting';
import { FEATURE, OWNER, VIEWER, AGENT, ctxOf, testEnv } from './d1';

/** RT-1532: AI cost policy: the pre-wake work check, the Opus cap on open floors, more effort for often-reopened classes. */

const NOW = Date.parse('2026-11-28T10:00:00.000Z');
const DAY = 86_400_000;
const iso = (ms: number) => new Date(ms).toISOString();
const ONE = { ROUTINE_FIRE_URL: 'https://api.test/fire-1', ROUTINE_FIRE_TOKEN: 'one', CLOUD_DISPATCH_TOKEN: 'dispatch-1' };

const route = (over: Partial<WorkRoute> = {}): WorkRoute =>
  ({ tier: 'standard', model: 'sonnet', effort: 'medium', reviewer: 'sonnet', lead_may_do: true, reason: 'rule', ...over });
const policyOn = (over: Record<string, unknown> = {}) => JSON.stringify({ mode: 'on', until: iso(NOW + DAY), ...over });

/** Hand fake of the live work answers. */
function fakeProbe(waiting: number[], slots: number): WorkProbe & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    stillWaiting: async (id) => { calls.push(`waiting:${id}`); return waiting.includes(id); },
    freeSlots: async () => { calls.push('slots'); return slots; },
  };
}

async function setup(over: Partial<Env> = ONE): Promise<Env> {
  const env = testEnv({ FILE_LINK_SECRET: 'test-secret', ...over } as never);
  await env.DB.prepare("UPDATE projects SET github = 'example-org/acme-pad-order' WHERE id = 'pad-order'").run();
  return env;
}
async function approved(env: Env, priority = 'normal', title = 'Việc thường'): Promise<number> {
  const made = await createRequest(ctxOf(env, OWNER), { ...FEATURE, priority, title } as never);
  const row = await env.DB.prepare('SELECT status FROM requests WHERE id = ?').bind(made.id).first<{ status: string }>();
  if (row?.status === 'submitted') await act(ctxOf(env, OWNER), made.id, 'approve');
  return made.id;
}
/** Delivered hand-overs of fresh feature requests, `reopened` of them reopened afterwards. */
async function seedOutcomes(env: Env, n: number, reopened: number, taskClass = ''): Promise<void> {
  for (let i = 0; i < n; i += 1) {
    const id = await approved(env, 'normal', `Việc đã giao ${i}`);
    await env.DB.prepare(
      `INSERT INTO dispatch_outcomes (request_id, project_id, granted_at, settled_at, outcome, reopens, task_class) VALUES (?, 'pad-order', ?, ?, 'delivered', ?, ?)`,
    ).bind(id, iso(NOW - 3 * DAY), iso(NOW - 2 * DAY), i < reopened ? 1 : 0, taskClass).run();
  }
}
const fetchRecorder = () => {
  const urls: string[] = [];
  const fetcher = (async (url: string) => { urls.push(url); return new Response('{}'); }) as unknown as typeof fetch;
  return { urls, fetcher };
};

afterEach(() => vi.restoreAllMocks());

describe('setting ai_cost_policy', () => {
  it('defaults to shadow for every lever; on needs an expiry and falls back to shadow once it passes', () => {
    expect(parseCostPolicy('', NOW)).toMatchObject({ mode: 'shadow', note: 'default', levers: { idle_check: 'shadow', opus_cap: 'shadow', reopen_effort: 'shadow' } });
    expect(parseCostPolicy(policyOn(), NOW)).toMatchObject({ mode: 'on', levers: { idle_check: 'on', opus_cap: 'on', reopen_effort: 'on' } });
    expect(parseCostPolicy(policyOn(), NOW + 2 * DAY)).toMatchObject({ mode: 'shadow', levers: { opus_cap: 'shadow' } });
    expect(parseCostPolicy(JSON.stringify({ mode: 'on' }), NOW)).toMatchObject({ mode: 'shadow', note: 'no expiry: default' });
    expect(parseCostPolicy('{not json', NOW)).toMatchObject({ mode: 'shadow', note: 'unreadable setting: default' });
    expect(parseCostPolicy(JSON.stringify({ mode: 'fast' }), NOW)).toMatchObject({ mode: 'shadow' });
  });

  it('lets one lever differ from the rest and keeps the reopen thresholds in range', () => {
    const p = parseCostPolicy(JSON.stringify({ mode: 'shadow', until: iso(NOW + DAY), levers: { idle_check: 'on' }, reopen_rate: 0.4, min_samples: 0 }), NOW);
    expect(p.levers).toEqual({ idle_check: 'on', opus_cap: 'shadow', reopen_effort: 'shadow' });
    expect(p.reopen_rate).toBe(0.4);
    expect(p.min_samples).toBe(5);
  });

  it('owner or iMac AI only; on gets an expiry, a lever can be switched alone', async () => {
    const env = testEnv();
    expect((await callTool(env, ctxOf(env, VIEWER), 'set_ai_cost_policy', { mode: 'on' })).isError).toBe(true);
    const on = await setAiCostPolicy(ctxOf(env, OWNER), { mode: 'on', days: 7 }, NOW);
    expect(on).toMatchObject({ mode: 'on', until: iso(NOW + 7 * DAY), levers: { idle_check: 'on', opus_cap: 'on', reopen_effort: 'on' } });
    const one = await setAiCostPolicy(ctxOf(env, AGENT), { mode: 'shadow', lever: 'opus_cap' }, NOW);
    expect(one.levers).toEqual({ idle_check: 'on', opus_cap: 'shadow', reopen_effort: 'on' });
    await expect(setAiCostPolicy(ctxOf(env, OWNER), { mode: 'max' }, NOW)).rejects.toThrow();
    await expect(setAiCostPolicy(ctxOf(env, OWNER), { mode: 'on', lever: 'everything' }, NOW)).rejects.toThrow();
    await expect(setAiCostPolicy(ctxOf(env, OWNER), { mode: 'on', days: 120 }, NOW)).rejects.toThrow();
  });
});

describe('Opus cap and effort raise (pure)', () => {
  it('moves Opus to Sonnet at high effort at least, the reviewer too; leaves a Sonnet route as it is', () => {
    expect(capOpus(route({ model: 'opus', effort: 'medium' }))).toMatchObject({ model: 'sonnet', effort: 'high', reviewer: 'sonnet' });
    expect(capOpus(route({ model: 'opus', effort: 'xhigh', reviewer: 'opus' }))).toMatchObject({ model: 'sonnet', effort: 'xhigh', reviewer: 'sonnet' });
    expect(capOpus(route({ reviewer: 'opus' }))).toMatchObject({ model: 'sonnet', effort: 'medium', reviewer: 'sonnet' });
    const plain = route();
    expect(capOpus(plain)).toBe(plain);
  });

  it('raises the effort one step, never past xhigh', () => {
    expect(raiseEffort(route({ effort: 'low' }), 'type:bug').effort).toBe('medium');
    expect(raiseEffort(route({ effort: 'high' }), 'type:bug')).toMatchObject({ effort: 'xhigh', model: 'sonnet' });
    const top = route({ effort: 'xhigh' });
    expect(raiseEffort(top, 'type:bug')).toBe(top);
  });

  it('a task class with enough deliveries decides; otherwise the request type; too few samples decide nothing', () => {
    const stats = classStats([
      { task_class: 'ui', type: 'feature', n: 5, reopened: 3 },
      { task_class: 'docs', type: 'feature', n: 6, reopened: 0 },
      { task_class: 'api', type: 'feature', n: 4, reopened: 2 },
      { task_class: '', type: 'bug', n: 5, reopened: 2 },
    ], 5);
    expect(proneClassOf(stats, 'docs', 'feature', 0.25)).toBeNull(); // six deliveries of docs, none reopened
    expect(proneClassOf(stats, 'ui', 'feature', 0.25)).toBe('class:ui');
    expect(proneClassOf(stats, 'api', 'feature', 0.25)).toBe('type:feature'); // api too few: features 5 of 15 reopened
    expect(proneClassOf(stats, '', 'bug', 0.25)).toBe('type:bug');
    expect(proneClassOf(stats, '', 'change', 0.25)).toBeNull();
  });
});

describe('applyCostPolicy (routing)', () => {
  it('shadow changes nothing; on caps an open-floor Opus route and leaves a locked one', async () => {
    const env = testEnv();
    const opus = route({ model: 'opus', effort: 'high', reviewer: 'opus' });
    const args = { request_id: 1, type: 'change', task_class: '', locked: false, route: opus };
    expect(await applyCostPolicy(env, args, NOW)).toBe(opus);
    await setSetting(env, SETTING_AI_COST_POLICY, policyOn(), iso(NOW));
    expect(await applyCostPolicy(env, args, NOW)).toMatchObject({ model: 'sonnet', effort: 'high', reviewer: 'sonnet' });
    expect(await applyCostPolicy(env, { ...args, locked: true }, NOW)).toBe(opus);
  });

  it('raises the effort of a class often reopened, even on a locked floor, only when on', async () => {
    const env = testEnv();
    await seedOutcomes(env, 5, 2);
    const plain = route({ effort: 'medium' });
    const args = { request_id: 1, type: 'feature', task_class: '', locked: true, route: plain };
    expect(await applyCostPolicy(env, args, NOW)).toBe(plain);
    await setSetting(env, SETTING_AI_COST_POLICY, policyOn(), iso(NOW));
    const raised = await applyCostPolicy(env, args, NOW);
    expect(raised).toMatchObject({ model: 'sonnet', effort: 'high' });
    expect(raised.reason).toContain('RT-1532');
    expect(await applyCostPolicy(env, { ...args, type: 'change' }, NOW)).toBe(plain);
  });

  it('a failed read keeps the route and logs the error', async () => {
    const env = testEnv();
    await setSetting(env, SETTING_AI_COST_POLICY, policyOn(), iso(NOW));
    await env.DB.prepare('DROP TABLE dispatch_outcomes').run();
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const plain = route();
    expect(await applyCostPolicy(env, { request_id: 1, type: 'feature', task_class: '', locked: false, route: plain }, NOW)).toBe(plain);
    expect(error.mock.calls.some(([line]) => String(line).includes('ai_cost_policy_failed'))).toBe(true);
  });
});

describe('pre-wake work check', () => {
  it('asks the request a wake is for; a round wake for nothing has no work; an event wake without a request needs a free slot', async () => {
    expect(await checkWork({ source: 'round', account: 'account-1', requestId: 7, project: 'p' }, fakeProbe([7], 0))).toEqual({ work: true, reason: 'request_waiting' });
    expect(await checkWork({ source: 'round', account: 'account-1', requestId: 7, project: 'p' }, fakeProbe([], 3))).toEqual({ work: false, reason: 'request_taken' });
    const none = fakeProbe([], 3);
    expect(await checkWork({ source: 'round', account: 'account-1' }, none)).toEqual({ work: false, reason: 'no_wake_target' });
    expect(none.calls).toEqual([]);
    expect(await checkWork({ source: 'event', account: 'account-1', project: 'p' }, fakeProbe([], 1))).toEqual({ work: true, reason: 'free_slot' });
    expect(await checkWork({ source: 'event', account: 'account-1', project: 'p' }, fakeProbe([], 0))).toEqual({ work: false, reason: 'no_free_slot' });
  });

  it('shadow (default) wakes anyway and notes it; on skips; off never asks; a failed check wakes', async () => {
    const env = testEnv();
    const target = { source: 'round' as const, account: 'account-1', requestId: 7, project: 'p' };
    const shadow = await precheckWake(env, NOW, target, fakeProbe([], 0));
    expect(shadow).toMatchObject({ proceed: true, work: false, mode: 'shadow' });
    expect(precheckNote(shadow)).toBe('would_skip:request_taken');
    await setSetting(env, SETTING_AI_COST_POLICY, policyOn(), iso(NOW));
    const on = await precheckWake(env, NOW, target, fakeProbe([], 0));
    expect(on).toMatchObject({ proceed: false, work: false, mode: 'on' });
    expect(precheckNote(on)).toBe('skipped:request_taken');
    expect(precheckNote(await precheckWake(env, NOW, target, fakeProbe([7], 0)))).toBeUndefined();
    await setSetting(env, SETTING_AI_COST_POLICY, policyOn({ levers: { idle_check: 'off' } }), iso(NOW));
    const off = fakeProbe([], 0);
    expect(await precheckWake(env, NOW, target, off)).toMatchObject({ proceed: true });
    expect(off.calls).toEqual([]);
    await setSetting(env, SETTING_AI_COST_POLICY, policyOn(), iso(NOW));
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const broken: WorkProbe = { stillWaiting: async () => { throw new Error('d1 down'); }, freeSlots: async () => 0 };
    expect(await precheckWake(env, NOW, target, broken)).toMatchObject({ proceed: true, reason: 'check_failed' });
    expect(error).toHaveBeenCalled();
  });

  it('a standby round with work still wakes when on, and the decision log carries no precheck note', async () => {
    const env = await setup();
    await approved(env, 'urgent', 'Việc khẩn');
    await setSetting(env, SETTING_AI_COST_POLICY, policyOn(), iso(NOW));
    const rec = fetchRecorder();
    expect(await fireStandby(env, NOW, rec.fetcher)).toBe('fired');
    expect(rec.urls).toHaveLength(1);
    const [round] = (await wakeDecisions(env, { limit: 1 })).decisions;
    expect(round?.accounts.find((a) => a.account === 'account-1')?.precheck).toBeUndefined();
  });

  it('an event wake for a request taken meanwhile wakes nobody when on, and still wakes in shadow', async () => {
    const taken = async (on: boolean) => {
      const env = await setup();
      const id = await approved(env, 'urgent', 'Việc khẩn');
      await approved(env, 'urgent', 'Việc khẩn khác'); // the queue stays open: only the request of the event is gone
      await env.DB.prepare("UPDATE requests SET claimed_by = 'imac', claim_until = ? WHERE id = ?").bind(iso(NOW + DAY), id).run();
      if (on) await setSetting(env, SETTING_AI_COST_POLICY, policyOn(), iso(NOW));
      const rec = fetchRecorder();
      return { outcome: await wakeOne(env, NOW, 'acme', [], rec.fetcher, 'pad-order', id), urls: rec.urls };
    };
    expect(await taken(false)).toMatchObject({ outcome: 'fired', urls: ['https://api.test/fire-1'] });
    expect(await taken(true)).toEqual({ outcome: 'idle', urls: [] });
  });
});
