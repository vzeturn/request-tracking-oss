import { describe, expect, it, vi } from 'vitest';
import { costBaseline, rollupSlot, runCostRollup } from '../src/services/costRollup';
import { getCostMonth, logWork } from '../src/services/work';
import { OWNER, ctxOf, testEnv } from './d1';
import { withAiUsage } from './migrate0066';

/** A moment in Vietnam time, as UTC milliseconds (Vietnam is UTC+7 all year). */
const vn = (day: string, hour: number, minute = 0): number =>
  Date.parse(`${day}T${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}:00.000+07:00`);

describe('hub rolls costs up every 8 hours (RT-0391)', () => {
  it('names the window by its Vietnamese day and start hour', () => {
    expect(rollupSlot(vn('2026-11-21', 0, 5))).toBe('2026-11-21T00');
    expect(rollupSlot(vn('2026-11-21', 7, 59))).toBe('2026-11-21T00');
    expect(rollupSlot(vn('2026-11-21', 8))).toBe('2026-11-21T08');
    expect(rollupSlot(vn('2026-11-21', 23, 59))).toBe('2026-11-21T16');
    // 23:30 UTC is already the next day in Vietnam, so the window belongs to that day.
    expect(rollupSlot(Date.parse('2026-11-21T23:30:00.000Z'))).toBe('2026-11-22T00');
  });

  it('runs once per window and leaves the figures unchanged on a second run', async () => {
    const env = withAiUsage(testEnv());
    const owner = ctxOf(env, OWNER);
    const at = vn('2026-11-21', 0, 10);
    await logWork(owner, { project_id: 'pad-order', kind: 'labor', description: 'Việc buổi sáng', hours: 2, amount_vnd: 1_000_000, month: '2026-11' });
    const first = await runCostRollup(env, at);
    expect(first).toMatchObject({ ran: true, slot: '2026-11-21T00', snapshot: true });
    expect(first.totals.logged_vnd).toBe(1_000_000);

    // Same window, run again: nothing happens and the trail keeps exactly one row.
    const again = await runCostRollup(env, at + 60_000);
    expect(again.ran).toBe(false);
    const runs = await env.DB.prepare('SELECT COUNT(*) AS n, SUM(logged_vnd) AS sum FROM cost_runs').first<{ n: number; sum: number }>();
    expect(runs).toMatchObject({ n: 1, sum: 1_000_000 });
  });

  it('still writes the window and its 00:00 baseline when the measured-AI read fails', async () => {
    const env = withAiUsage(testEnv());
    const owner = ctxOf(env, OWNER);
    await logWork(owner, { project_id: 'pad-order', kind: 'labor', description: 'Việc buổi sáng', hours: 2, amount_vnd: 1_000_000, month: '2026-11' });
    await env.DB.prepare('DROP TABLE ai_session_usage').run();
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const run = await runCostRollup(env, vn('2026-11-21', 0, 10));
    expect(run).toMatchObject({ ran: true, snapshot: true });
    const row = await env.DB.prepare('SELECT logged_vnd, ai_measured_vnd, sources FROM cost_runs').first<{ logged_vnd: number; ai_measured_vnd: number; sources: string }>();
    expect(row).toMatchObject({ logged_vnd: 1_000_000, ai_measured_vnd: 0 });
    expect(JSON.parse(row!.sources).ai_measured.error).toContain('ai_session_usage');
    const base = await env.DB.prepare("SELECT logged_vnd FROM cost_snapshots WHERE day = '2026-11-21' AND org = ''").first<{ logged_vnd: number }>();
    expect(base?.logged_vnd).toBe(1_000_000);
    expect(error.mock.calls.some(([line]) => String(line).includes('cost_rollup_ai_failed'))).toBe(true);
    error.mockRestore();
  });

  it('keeps the stored 00:00 figure even when a log arrives later for the same month', async () => {
    const env = withAiUsage(testEnv());
    const owner = ctxOf(env, OWNER);
    await logWork(owner, { project_id: 'pad-order', kind: 'labor', description: 'Việc hôm trước', hours: 1, amount_vnd: 500_000, month: '2026-11' });
    await runCostRollup(env, vn('2026-11-21', 0, 5));
    const base = await costBaseline(env, '2026-11-21', null);
    expect(base).toMatchObject({ day: '2026-11-21', logged_vnd: 500_000 });

    // The afternoon window must not move the baseline, however much is logged in between.
    await logWork(owner, { project_id: 'pad-order', kind: 'labor', description: 'Việc buổi chiều', hours: 3, amount_vnd: 1_500_000, month: '2026-11' });
    await runCostRollup(env, vn('2026-11-21', 16, 5));
    expect(await costBaseline(env, '2026-11-21', null)).toMatchObject({ logged_vnd: 500_000 });

    const month = await getCostMonth(owner, '2026-11', null, vn('2026-11-21', 17));
    expect(month.since_midnight).toMatchObject({ day: '2026-11-21', logged_vnd: 1_500_000 });
  });

  it('reports no increase before the day has a baseline, and snapshots each organisation', async () => {
    const env = withAiUsage(testEnv());
    const owner = ctxOf(env, OWNER);
    await logWork(owner, { project_id: 'site-backup', kind: 'labor', description: 'Việc nội bộ SR', hours: 1, amount_vnd: 400_000, month: '2026-11' });
    await logWork(owner, { project_id: 'pad-order', kind: 'labor', description: 'Việc của đối tác', hours: 1, amount_vnd: 600_000, month: '2026-11' });
    // No rollup has run for this day yet: the page shows the figures without an increase rather than a wrong one.
    expect((await getCostMonth(owner, '2026-11', null, vn('2026-11-21', 9))).since_midnight).toBeNull();

    await runCostRollup(env, vn('2026-11-21', 0, 1));
    expect(await costBaseline(env, '2026-11-21', null)).toMatchObject({ logged_vnd: 1_000_000 });
    expect(await costBaseline(env, '2026-11-21', 'acme')).toMatchObject({ logged_vnd: 600_000 });
    expect(await costBaseline(env, '2026-11-21', 'sr')).toMatchObject({ logged_vnd: 400_000 });
  });

  it('does not compare an older month against today', async () => {
    const env = withAiUsage(testEnv());
    const owner = ctxOf(env, OWNER);
    await logWork(owner, { project_id: 'pad-order', kind: 'labor', description: 'Việc tháng trước', hours: 1, amount_vnd: 300_000, month: '2026-10' });
    await runCostRollup(env, vn('2026-11-21', 0, 2));
    expect((await getCostMonth(owner, '2026-10', null, vn('2026-11-21', 9))).since_midnight).toBeNull();
  });
});
