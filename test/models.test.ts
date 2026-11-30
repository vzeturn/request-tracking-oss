import { afterEach, describe, expect, it, vi } from 'vitest';
import { acceptModel } from '../src/ai/acceptCheck';
import { enrichModel } from '../src/ai/customerEnrich';
import { healthEscalateModel, healthModel } from '../src/ai/healthCheck';
import { JOB_KINDS, JOB_TIERS, TIER_MODELS, isHardRequest, modelFor, route } from '../src/ai/models';
import { improveModel } from '../src/ai/selfImprove';
import { escalateModel, triageModel } from '../src/ai/triager';
import { routeModel } from '../src/services/aiusage';
import { testEnv } from './d1';

const HAIKU = 'claude-haiku-5-5';
const SONNET = 'claude-sonnet-5-5';
const OPUS = 'claude-opus-5-5';

const raw = (env: ReturnType<typeof testEnv>) => (env.DB as unknown as { raw: { exec: (sql: string) => void } }).raw;

afterEach(() => vi.restoreAllMocks());

describe('routing table', () => {
  it('maps every job kind to a tier and every tier to the current models', () => {
    expect(TIER_MODELS).toEqual({ cheap: HAIKU, strong: SONNET, top: OPUS });
    for (const kind of JOB_KINDS) expect(TIER_MODELS[JOB_TIERS[kind]]).toBeTruthy();
  });

  it('keeps one-step work cheap and multi-step reasoning strong', () => {
    const env = testEnv();
    expect(modelFor(env, 'intake')).toBe(SONNET);
    expect(enrichModel(env)).toBe(HAIKU);
    expect(acceptModel(env)).toBe(HAIKU);
    expect(acceptModel(env, true)).toBe(SONNET);
    expect(triageModel(env)).toBe(HAIKU);
    expect(escalateModel(env)).toBe(OPUS);
    expect(modelFor(env, 'splitter')).toBe(SONNET);
    expect(modelFor(env, 'opsAgent.lookup')).toBe(HAIKU);
    expect(modelFor(env, 'opsAgent.change')).toBe(SONNET);
    expect(modelFor(env, 'opsAgent.investigate')).toBe(SONNET);
    expect(healthModel(env)).toBe(HAIKU);
    expect(healthEscalateModel(env)).toBe(SONNET);
    expect(improveModel(env)).toBe(SONNET);
  });

  it('lets every existing *_MODEL variable keep its meaning', () => {
    const env = testEnv({
      TRIAGE_MODEL: 'm-triage', TRIAGE_ESCALATE_MODEL: 'm-esc', INTAKE_MODEL: 'm-intake',
      CUSTOMER_MODEL: 'm-cust', OPS_MODEL: 'm-ops', ACCEPT_MODEL: 'm-accept', HEALTH_MODEL: 'm-health',
      HEALTH_ESCALATE_MODEL: 'm-health-esc', IMPROVE_MODEL: 'm-improve',
    });
    expect([triageModel(env), escalateModel(env), modelFor(env, 'intake'), modelFor(env, 'splitter')])
      .toEqual(['m-triage', 'm-esc', 'm-intake', 'm-intake']);
    expect([enrichModel(env), acceptModel(env), acceptModel(env, true), healthModel(env), healthEscalateModel(env), improveModel(env)])
      .toEqual(['m-cust', TIER_MODELS.cheap, 'm-accept', 'm-health', 'm-health-esc', 'm-improve']);
    // RT-0394: ACCEPT_MODEL only names the escalation model; the first round keeps the cheap tier unless ACCEPT_CHEAP_MODEL is set.
    expect(acceptModel(testEnv({ ACCEPT_CHEAP_MODEL: 'm-cheap' }))).toBe('m-cheap');
    for (const job of ['lookup', 'change', 'investigate'] as const) expect(modelFor(env, `opsAgent.${job}`)).toBe('m-ops');
  });

  it("still turns the triage escalation off with 'off' or when it equals the first model", () => {
    expect(escalateModel(testEnv({ TRIAGE_ESCALATE_MODEL: 'off' }))).toBeNull();
    expect(escalateModel(testEnv({ TRIAGE_MODEL: OPUS }))).toBeNull();
  });
});

describe('isHardRequest', () => {
  it('reads the documented signals', () => {
    expect(isHardRequest({ priority: 'urgent' })).toBe(true);
    expect(isHardRequest({ type: 'bug', severity: 'critical' })).toBe(true);
    expect(isHardRequest({ type: 'bug', severity: 'blocker' })).toBe(true);
    expect(isHardRequest({ type: 'bug', severity: 'major' })).toBe(false);
    expect(isHardRequest({ tier: 'hard' })).toBe(true);
    expect(isHardRequest({ compliance: 'concern' })).toBe(true);
    expect(isHardRequest({ compliance: 'ok', tier: 'standard', priority: 'high' })).toBe(false);
    expect(isHardRequest({ investigation: true })).toBe(true);
  });
});

describe('budget guard', () => {
  it('downgrades a stronger tier to the cheap model when the budget says no, and logs it', () => {
    const log = vi.spyOn(console, 'info').mockImplementation(() => undefined);
    const env = testEnv();
    expect(route(env, 'opsAgent.investigate')).toEqual({ kind: 'opsAgent.investigate', tier: 'strong', model: SONNET, downgraded: false });
    expect(route(env, 'opsAgent.investigate', false)).toEqual({ kind: 'opsAgent.investigate', tier: 'cheap', model: HAIKU, downgraded: true });
    expect(route(env, 'opsAgent.lookup', false).downgraded).toBe(false);
    expect(log.mock.calls.map((c) => String(c[0])).filter((l) => l.includes('model_downgraded_budget'))).toHaveLength(1);
  });

  it('keeps the strong model while the day has room for the run, and falls back when it does not', async () => {
    vi.spyOn(console, 'info').mockImplementation(() => undefined);
    // A fixed day cap: the per-key day limit (RT-0701) moves with the date in the key's cycle.
    const env = testEnv({ AI_DAILY_USD: '10' });
    const now = Date.now();
    expect((await routeModel(env, 'opsAgent.investigate', 'ops', now, 1.5)).model).toBe(SONNET);
    raw(env).exec(`INSERT INTO ai_usage (kind, model, cost_usd, created_at) VALUES ('ops', '${SONNET}', 9, '${new Date(now).toISOString()}')`);
    const routed = await routeModel(env, 'opsAgent.investigate', 'ops', now, 1.5);
    expect(routed).toMatchObject({ model: HAIKU, downgraded: true });
    expect((await routeModel(env, 'opsAgent.investigate', 'ops', now, 0.5)).model).toBe(SONNET);
  });
});
