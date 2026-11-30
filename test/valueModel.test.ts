import { describe, expect, it, vi } from 'vitest';
import { createRequest } from '../src/services/requests';
import { act } from '../src/services/workflow';
import {
  VALUE_CONSTANTS, VALUE_MODEL_VERSION, computeValue, recordRequestValue, runValueSweep, sweepRequestValues, type ValueInput,
} from '../src/services/valueModel';
import { AGENT, FEATURE, OWNER, PARTNER, ctxOf, testEnv } from './d1';

/** RT-0524 (V1): every closed request carries a value estimate with its calculation written out. */

const base: ValueInput = {
  status: 'accepted', type: 'feature', priority: 'normal', severity: null, estimate_hours: 4,
  created_at: '2026-11-16T01:00:00.000Z', delivered_at: '2026-11-16T11:00:00.000Z', closed_at: '2026-11-16T12:00:00.000Z', reopens: 0,
};

describe('value model (pure)', () => {
  it('saves the automated share of the estimate on a feature and avoids no incident', () => {
    const v = computeValue(base);
    expect(v.model_version).toBe(VALUE_MODEL_VERSION);
    expect(v.hours_saved).toBeCloseTo(4 * VALUE_CONSTANTS.automation_share);
    expect(v.incidents_avoided).toBe(0);
    expect(v.revenue_protected_vnd).toBe(0);
    // The calculation is shown with its inputs and constants.
    expect(v.method).toContain('Giờ tiết kiệm = 4 giờ ước lượng × 0,6');
    expect(v.method).toContain(`= 2,4 giờ`);
    expect(v.method).toContain(`mô hình v${VALUE_MODEL_VERSION}`);
  });

  it('falls back to the default hours of the type when there is no estimate', () => {
    const v = computeValue({ ...base, estimate_hours: null, type: 'integration' });
    expect(v.hours_saved).toBeCloseTo(VALUE_CONSTANTS.default_hours.integration * VALUE_CONSTANTS.automation_share);
    expect(v.method).toContain('mặc định của loại');
  });

  it('counts an urgent bug fixed fast as one incident avoided and its full revenue at risk', () => {
    const v = computeValue({ ...base, type: 'bug', priority: 'urgent' });
    expect(v.incidents_avoided).toBe(1);
    expect(v.revenue_protected_vnd).toBe(VALUE_CONSTANTS.revenue_at_risk_vnd.urgent);
    expect(v.method).toContain('10.000.000 ₫');
  });

  it('lifts the risk level by severity and lets slow fixes protect less, never below the floor', () => {
    const blocker = computeValue({ ...base, type: 'bug', priority: 'low', severity: 'blocker' });
    expect(blocker.incidents_avoided).toBe(1);
    expect(blocker.revenue_protected_vnd).toBe(VALUE_CONSTANTS.revenue_at_risk_vnd.urgent);
    // 24h fast window + 84h = half the decay: 1 − 0.75 × 0.5 = 0.625 of the risk.
    const slow = computeValue({ ...base, type: 'bug', priority: 'high', delivered_at: new Date(Date.parse(base.created_at) + 108 * 3600_000).toISOString() });
    expect(slow.revenue_protected_vnd).toBe(Math.round(VALUE_CONSTANTS.revenue_at_risk_vnd.high * 0.625 / 1000) * 1000);
    const late = computeValue({ ...base, type: 'bug', priority: 'high', delivered_at: '2026-12-30T00:00:00.000Z' });
    expect(late.revenue_protected_vnd).toBe(VALUE_CONSTANTS.revenue_at_risk_vnd.high * VALUE_CONSTANTS.floor_share);
  });

  it('weighs an ordinary bug lower than an incident', () => {
    const v = computeValue({ ...base, type: 'bug', priority: 'normal' });
    expect(v.incidents_avoided).toBe(VALUE_CONSTANTS.bug_weight);
    expect(v.revenue_protected_vnd).toBe(Math.round(VALUE_CONSTANTS.bug_weight * VALUE_CONSTANTS.revenue_at_risk_vnd.normal / 1000) * 1000);
  });

  it('lowers every figure for each reopen, capped', () => {
    const once = computeValue({ ...base, type: 'bug', priority: 'urgent', reopens: 1 });
    expect(once.incidents_avoided).toBe(0.75);
    expect(once.hours_saved).toBeCloseTo(4 * 0.6 * 0.75);
    expect(once.method).toContain('mở lại 1 lần');
    const many = computeValue({ ...base, reopens: 9 });
    expect(many.hours_saved).toBeCloseTo(4 * 0.6 * 0.5);
  });

  it('gives a rejected or cancelled request zero value and says why', () => {
    for (const status of ['rejected', 'cancelled'] as const) {
      const v = computeValue({ ...base, status, type: 'bug', priority: 'urgent' });
      expect([v.hours_saved, v.incidents_avoided, v.revenue_protected_vnd]).toEqual([0, 0, 0]);
      expect(v.method).toContain('không bàn giao');
    }
  });
});

async function closedRequest(env: ReturnType<typeof testEnv>, over: Record<string, unknown> = {}) {
  const created = await createRequest(ctxOf(env, PARTNER), { ...FEATURE, ...over });
  await act(ctxOf(env, OWNER), created.id, 'approve');
  await act(ctxOf(env, AGENT), created.id, 'start');
  await act(ctxOf(env, AGENT), created.id, 'deliver', { solution: 'Đã thêm phiếu món riêng.', result: 'In thử được 3 phiếu món.' });
  return created.id;
}

const valueRow = (env: ReturnType<typeof testEnv>, id: number) => env.DB.prepare('SELECT * FROM request_value WHERE request_id = ?')
  .bind(id).first<{ hours_saved: number; method: string; model_version: number; computed_at: string }>();

describe('value model (stored)', () => {
  it('records the value when a request is accepted and drops it on reopen', async () => {
    const env = testEnv();
    const id = await closedRequest(env);
    await act(ctxOf(env, PARTNER), id, 'accept');
    await vi.waitFor(async () => expect(await valueRow(env, id)).not.toBeNull());
    const row = await valueRow(env, id);
    expect(row?.model_version).toBe(VALUE_MODEL_VERSION);
    expect(row?.method).toContain('Giờ tiết kiệm');
    await act(ctxOf(env, PARTNER), id, 'reopen', { note: 'Phiếu món in thiếu tên bàn.' });
    await vi.waitFor(async () => expect(await valueRow(env, id)).toBeNull());
  });

  it('backfills closed requests, recomputes after a re-close with the reopen counted, and is idempotent', async () => {
    const env = testEnv();
    const id = await closedRequest(env, { estimate_hours: 5 });
    await env.DB.prepare('UPDATE requests SET estimate_hours = 5 WHERE id = ?').bind(id).run();
    await env.DB.prepare("UPDATE requests SET status = 'accepted', closed_at = '2026-11-16T12:00:00.000Z' WHERE id = ?").bind(id).run();
    const open = await createRequest(ctxOf(env, PARTNER), { ...FEATURE, title: 'Việc còn mở' });

    const first = await sweepRequestValues(env, Date.parse('2026-11-17T00:00:00Z'));
    expect(first).toEqual({ computed: 1, dropped: 0 });
    expect((await valueRow(env, id))?.hours_saved).toBe(3);
    expect(await valueRow(env, open.id)).toBeNull();
    expect(await sweepRequestValues(env, Date.parse('2026-11-17T00:05:00Z'))).toEqual({ computed: 0, dropped: 0 });

    // Reopened behind the hooks' back: the sweep drops the stale value; closed again, it is recomputed with the reopen.
    await env.DB.prepare("UPDATE requests SET status = 'in_progress', closed_at = NULL WHERE id = ?").bind(id).run();
    await env.DB.prepare("INSERT INTO events (request_id, actor, actor_kind, kind, detail, created_at) VALUES (?, 'An', 'partner', 'action:reopen', 'Hoàn tất → Chờ duyệt', '2026-11-18T00:00:00.000Z')").bind(id).run();
    expect(await sweepRequestValues(env, Date.parse('2026-11-18T00:05:00Z'))).toEqual({ computed: 0, dropped: 1 });
    await env.DB.prepare("UPDATE requests SET status = 'accepted', closed_at = '2026-11-19T00:00:00.000Z' WHERE id = ?").bind(id).run();
    expect(await sweepRequestValues(env, Date.parse('2026-11-19T00:05:00Z'))).toEqual({ computed: 1, dropped: 0 });
    expect((await valueRow(env, id))?.hours_saved).toBe(2.25);
    expect((await valueRow(env, id))?.method).toContain('mở lại 1 lần');
  });

  it('does nothing for a request that is not closed', async () => {
    const env = testEnv();
    const created = await createRequest(ctxOf(env, PARTNER), FEATURE);
    expect(await recordRequestValue(env, created.id)).toBeNull();
    expect(await valueRow(env, created.id)).toBeNull();
  });
});

describe('value sweep pace (RT-0524 review)', () => {
  it('runs the full sweep at most hourly from the cron', async () => {
    const env = testEnv();
    const at = Date.parse('2026-11-17T00:00:00Z');
    expect(await runValueSweep(env, at)).toEqual({ computed: 0, dropped: 0 });
    expect(await runValueSweep(env, at + 5 * 60_000)).toEqual({ skipped: true });
    expect(await runValueSweep(env, at + 61 * 60_000)).toEqual({ computed: 0, dropped: 0 });
  });
});
