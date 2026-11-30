import { describe, expect, it } from 'vitest';
import type { Triager } from '../src/ai/triager';
import { escalateModel } from '../src/ai/triager';
import { usageOf } from '../src/ai/usage';
import type { TriageVerdict } from '../src/shared';
import { dailyBudget, dayStart, monthStart, recordUsage, weekStart } from '../src/services/aiusage';
import { createRequest } from '../src/services/requests';
import { needsEscalation, runTriage } from '../src/services/triage';
import { FEATURE, PARTNER, ctxOf, testEnv } from './d1';

const VERDICT: TriageVerdict = {
  summary: 'Tóm tắt.', completeness: 'ready', questions: [],
  suggested_type: 'feature', suggested_priority: 'normal', suggested_severity: 'none', tier: 'standard', estimate_hours: 2, related: [],
  risks: '', recommendation: 'approve', reason: 'Rõ.', duplicate_of: null, covers_more: false, compliance: 'ok', compliance_note: '',
  quick_answers: [], proposed_title: 'Tiêu đề', proposed_description: 'Mô tả.', proposed_criteria: ['Đạt'], handling: 'code',
};

/** Spends `usd` on `kind` now, as one recorded call (Sonnet output at $10 per million tokens). */
async function spend(env: ReturnType<typeof testEnv>, kind: 'triage' | 'accept', usd: number): Promise<void> {
  await recordUsage(env, kind, usageOf('claude-sonnet-5-5', { input_tokens: 0, output_tokens: Math.round(usd * 100_000) }));
}

function fake(model: string, verdict: Partial<TriageVerdict>, calls: string[]): Triager {
  return async () => {
    calls.push(model);
    return { verdict: { ...VERDICT, ...verdict }, model, inputTokens: 100, outputTokens: 50, costUsd: model === 'cheap' ? 0.01 : 0.2 };
  };
}

const send = async (): Promise<void> => {};

describe('daily AI budget (ADR 0035)', () => {
  it('starts the day at midnight Vietnam time', () => {
    expect(dayStart(Date.parse('2026-11-19T16:59:00Z'))).toBe('2026-11-18T17:00:00.000Z');
    expect(dayStart(Date.parse('2026-11-19T17:00:00Z'))).toBe('2026-11-19T17:00:00.000Z');
  });

  it('starts the week on Monday and the month on the 1st, Vietnam time', () => {
    // Thursday 2026-11-19 noon in Vietnam.
    expect(weekStart(Date.parse('2026-11-19T05:00:00Z'))).toBe('2026-11-15T17:00:00.000Z');
    expect(weekStart(Date.parse('2026-11-15T17:00:00Z'))).toBe('2026-11-15T17:00:00.000Z');
    expect(weekStart(Date.parse('2026-11-15T16:59:00Z'))).toBe('2026-11-08T17:00:00.000Z');
    expect(monthStart(Date.parse('2026-11-30T17:00:00Z'))).toBe('2026-11-30T17:00:00.000Z');
    expect(monthStart(Date.parse('2026-11-19T05:00:00Z'))).toBe('2026-10-31T17:00:00.000Z');
  });

  it('caps the day, keeping a reserve for essential work', async () => {
    const env = { ...testEnv(), AI_DAILY_USD: '2' };
    await spend(env, 'triage', 1.6);
    expect(await dailyBudget(env, 'accept', Date.now())).toMatchObject({ ok: false, limit: 1.5, window: 'day' });
    expect(await dailyBudget(env, 'triage', Date.now())).toMatchObject({ ok: true, limit: 2, window: 'day' });
    await spend(env, 'accept', 0.5);
    expect((await dailyBudget(env, 'ops', Date.now())).ok).toBe(false);
  });

  it('lets the days share the week but not overrun it, nor the month', async () => {
    const env = { ...testEnv(), AI_DAILY_USD: '10', AI_WEEKLY_USD: '8', AI_MONTHLY_USD: '100' };
    await spend(env, 'triage', 3);
    // 7 left today but only 5 in the week: the week binds.
    expect(await dailyBudget(env, 'triage', Date.now())).toMatchObject({ ok: true, window: 'week', limit: 8 });
    await spend(env, 'triage', 5);
    expect(await dailyBudget(env, 'triage', Date.now())).toMatchObject({ ok: false, window: 'week' });
    const tight = { ...env, AI_WEEKLY_USD: '50', AI_MONTHLY_USD: '7' };
    expect(await dailyBudget(tight, 'triage', Date.now())).toMatchObject({ ok: false, window: 'month' });
  });

  it('pauses the pre-review once the day is spent', async () => {
    const env = testEnv();
    await createRequest(ctxOf(env, PARTNER), FEATURE);
    await spend(env, 'triage', 205); // past key 1's whole cycle (RT-0701), whatever the date
    const calls: string[] = [];
    expect(await runTriage(env, Date.now(), fake('cheap', {}, calls), send)).toMatchObject({ read: 0, skipped: 'budget' });
    expect(calls).toEqual([]);
  });

  it('refuses nothing for cost while AI_BUDGET_OFF is set, and still measures the spend', async () => {
    // The owner would rather pay than have a request sit unworked (2026-11-21). Every window is far past its cap
    // here, so a gate anywhere in the chain would show up as skipped: 'budget'.
    const env = { ...testEnv(), AI_BUDGET_OFF: '1', AI_DAILY_USD: '1', AI_WEEKLY_USD: '1', AI_MONTHLY_USD: '1' };
    await spend(env, 'triage', 500);
    const over = await dailyBudget(env, 'triage', Date.now());
    expect(over.ok).toBe(true);
    expect(over.spent).toBeGreaterThan(over.limit); // the reading stays honest, it just no longer blocks
    await createRequest(ctxOf(env, PARTNER), FEATURE);
    const calls: string[] = [];
    expect(await runTriage(env, Date.now(), fake('cheap', {}, calls), send)).toMatchObject({ read: 1, skipped: '' });
    expect(calls).toEqual(['cheap']);
  });
});

describe('pre-review escalation', () => {
  it('reads a routine request on the cheap model only', async () => {
    const env = testEnv();
    await createRequest(ctxOf(env, PARTNER), FEATURE);
    const calls: string[] = [];
    await runTriage(env, Date.now(), fake('cheap', {}, calls), send, fake('strong', {}, calls));
    expect(calls).toEqual(['cheap']);
  });

  it('reads a hard request again on the strong model and keeps both costs', async () => {
    const env = testEnv();
    const created = await createRequest(ctxOf(env, PARTNER), FEATURE);
    const calls: string[] = [];
    await runTriage(env, Date.now(), fake('cheap', { tier: 'hard' }, calls), send, fake('strong', { tier: 'hard', summary: 'Kỹ.' }, calls));
    expect(calls).toEqual(['cheap', 'strong']);
    const row = await env.DB.prepare('SELECT model, summary, cost_usd FROM triage WHERE request_id = ?').bind(created.id)
      .first<{ model: string; summary: string; cost_usd: number }>();
    expect(row).toMatchObject({ model: 'strong', summary: 'Kỹ.' });
    expect(row?.cost_usd).toBeCloseTo(0.21);
  });

  it('escalates only a hard request or a compliance doubt (ADR 0056)', () => {
    expect(needsEscalation(VERDICT)).toBe(false);
    expect(needsEscalation({ ...VERDICT, tier: 'hard' })).toBe(true);
    expect(needsEscalation({ ...VERDICT, compliance: 'concern' })).toBe(true);
    expect(needsEscalation({ ...VERDICT, compliance: 'violation' }, 'an@acme.example')).toBe(true);
    // Urgency or severity alone is read well enough by the first model.
    expect(needsEscalation({ ...VERDICT, suggested_priority: 'urgent' })).toBe(false);
    expect(needsEscalation({ ...VERDICT, suggested_severity: 'blocker' })).toBe(false);
    expect(needsEscalation({ ...VERDICT, suggested_severity: 'critical' })).toBe(false);
  });

  it('never escalates a request the hub filed itself', () => {
    for (const requester of ['system:improver', 'system:alerts', 'system:infra', 'system:invoice']) {
      expect(needsEscalation({ ...VERDICT, tier: 'hard', compliance: 'concern' }, requester)).toBe(false);
    }
    expect(needsEscalation({ ...VERDICT, tier: 'hard' }, 'owner-direct')).toBe(true);
  });

  it('defaults to Opus for escalation and can be switched off', () => {
    const env = testEnv();
    expect(escalateModel(env)).toBe('claude-opus-5-5');
    expect(escalateModel({ ...env, TRIAGE_ESCALATE_MODEL: 'off' })).toBeNull();
    expect(escalateModel({ ...env, TRIAGE_MODEL: 'claude-opus-5-5' })).toBeNull();
  });
});
