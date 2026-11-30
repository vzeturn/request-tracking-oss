import { readFileSync } from 'node:fs';
import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';
import { AppError, type Env } from '../src/env';
import { api } from '../src/routes/api';
import { createRequest } from '../src/services/requests';
import { cycleMs, forecast, interpolated, loadForecast, workStart, type CycleSample, type ForecastSubject } from '../src/services/forecast';
import { FEATURE, OTHER_PARTNER, OWNER, PARTNER, ctxOf, testEnv } from './d1';

const DAY = 86_400_000;
// 2026-11-21 03:00 UTC = 10:00 in Vietnam, so calendar days in Vietnam and UTC agree.
const NOW = Date.parse('2026-11-21T03:00:00Z');
const days = (...list: number[]): CycleSample[] => list.map((d) => ({ project_id: 'p1', type: 'feature', ms: d * DAY }));
const subject = (over: Partial<ForecastSubject> = {}): ForecastSubject => ({
  project_id: 'p1', type: 'feature', status: 'approved', start: NOW, told_planned_date: null, desired_date: null, ...over,
});

describe('forecast (pure)', () => {
  it('gives a P10–P90 range and its middle, not a single date', () => {
    // Interpolated: P10 = 1.9 days, P50 = 5.5, P90 = 9.1 from 10:00 on 21/11 (Vietnam time).
    const f = forecast(subject(), days(1, 2, 3, 4, 5, 6, 7, 8, 9, 10), NOW)!;
    expect(f).toMatchObject({ low_date: '2026-11-23', p50_date: '2026-11-26', high_date: '2026-11-30', sample_size: 10, basis: 'project', by_type: true, late: false });
    expect(f.low_date < f.high_date).toBe(true);
  });

  it('interpolates between ranks instead of taking the sample minimum and maximum', () => {
    const ten = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
    expect(interpolated(ten, 10)).toBeCloseTo(1.9, 10);
    expect(interpolated(ten, 50)).toBeCloseTo(5.5, 10);
    expect(interpolated(ten, 90)).toBeCloseTo(9.1, 10);
    expect(interpolated([4, 1, 3, 2], 50)).toBeCloseTo(2.5, 10);
    expect(interpolated([7], 90)).toBe(7);
  });

  it('counts only cycles at least as long as the time already spent, and what is left of them', () => {
    // 4 days in: the 1–3 day cycles are gone, the other nine have 0..8 days left (P10 0.8, P50 4, P90 7.2 days).
    const f = forecast(subject({ start: NOW - 4 * DAY }), days(1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12), NOW)!;
    expect(f.sample_size).toBe(9);
    expect(f.elapsed_days).toBe(4);
    expect([f.low_date, f.p50_date, f.high_date]).toEqual(['2026-11-22', '2026-11-25', '2026-11-28']);
    // Only seven left past the elapsed time: under MIN_CONDITIONAL (8), so no forecast.
    expect(forecast(subject({ start: NOW - 4 * DAY }), days(1, 2, 3, 4, 5, 6, 7, 8, 9, 10), NOW)).toBeNull();
  });

  it('a request not yet started counts from now', () => {
    expect(forecast(subject({ status: 'submitted', start: null }), days(1, 2, 3, 4, 5, 6, 7, 8), NOW)!.elapsed_days).toBe(0);
  });

  it('falls back to every project of the type, then to everything, when the project has too few', () => {
    const other = (type: string, n: number): CycleSample[] => Array.from({ length: n }, (_, i) => ({ project_id: 'p2', type, ms: (i + 1) * DAY }));
    const byType = forecast(subject(), [...days(2, 3), ...other('feature', 8)], NOW)!;
    expect(byType).toMatchObject({ basis: 'all', by_type: true, sample_size: 10 });
    const any = forecast(subject(), [...days(2, 3), ...other('bug', 8)], NOW)!;
    expect(any).toMatchObject({ basis: 'all', by_type: false, sample_size: 10 });
  });

  it('moves to the wider pool when too few similar cycles are longer than the elapsed time', () => {
    const wide: CycleSample[] = Array.from({ length: 8 }, (_, i) => ({ project_id: 'p2', type: 'feature', ms: (20 + i) * DAY }));
    const f = forecast(subject({ start: NOW - 9.5 * DAY }), [...days(1, 2, 3, 4, 5, 6, 7, 8, 9, 10), ...wide], NOW)!;
    expect(f).toMatchObject({ basis: 'all', by_type: true, sample_size: 9 });
  });

  it('warns when the middle lands after the date told to the partner, and says how far', () => {
    const samples = days(1, 2, 3, 4, 5, 6, 7, 8, 9, 10);
    const told = forecast(subject({ told_planned_date: '2026-11-23', desired_date: '2026-12-31' }), samples, NOW)!;
    expect(told).toMatchObject({ late: true, target_date: '2026-11-23', target_kind: 'told' });
    expect(told.late_reason).toContain('26/11');
    expect(told.late_reason).toContain('ngày đã hẹn 23/11');
    const surely = forecast(subject({ told_planned_date: '2026-11-21' }), samples, NOW)!;
    expect(surely.late_reason).toMatch(/^Ngay cả mốc sớm/);
    const desired = forecast(subject({ desired_date: '2026-11-22' }), samples, NOW)!;
    expect(desired).toMatchObject({ late: true, target_kind: 'desired' });
    expect(forecast(subject({ told_planned_date: '2026-11-26' }), samples, NOW)!).toMatchObject({ late: false, late_reason: '' });
  });

  it('dates by the Vietnam calendar day, also between 17:00 and 23:59 UTC', () => {
    // 18:00 UTC on 21/11 is 01:00 on 22/11 in Vietnam; 4.8 hours later is still 21/11 in UTC but 22/11 in Vietnam.
    const late = Date.parse('2026-11-21T18:00:00Z');
    const short: CycleSample[] = Array.from({ length: 8 }, () => ({ project_id: 'p1', type: 'feature', ms: 0.2 * DAY }));
    const f = forecast(subject({ start: late, desired_date: '2026-11-21' }), short, late)!;
    expect([f.low_date, f.p50_date, f.high_date]).toEqual(['2026-11-22', '2026-11-22', '2026-11-22']);
    expect(f).toMatchObject({ late: true, target_kind: 'desired' });
  });

  it('gives no forecast without enough data or for a request that is not open', () => {
    expect(forecast(subject(), [], NOW)).toBeNull();
    expect(forecast(subject(), days(1, 2, 3, 4, 5, 6, 7), NOW)).toBeNull();
    expect(forecast(subject({ start: NOW - 30 * DAY }), days(1, 2, 3, 4, 5, 6, 7, 8), NOW)).toBeNull();
    for (const status of ['delivered', 'accepted', 'rejected', 'cancelled'] as const) {
      expect(forecast(subject({ status }), days(1, 2, 3, 4, 5, 6, 7, 8), NOW)).toBeNull();
    }
  });

  it('measures a cycle from approval (else start, else creation) to delivery (else close)', () => {
    expect(workStart({ decided_at: '2026-11-02T00:00:00Z', started_at: '2026-11-01T00:00:00Z' })).toBe(Date.parse('2026-11-02T00:00:00Z'));
    expect(workStart({ started_at: '2026-11-01T00:00:00Z' })).toBe(Date.parse('2026-11-01T00:00:00Z'));
    expect(workStart({})).toBeNull();
    expect(cycleMs({ created_at: '2026-11-01T00:00:00Z', closed_at: '2026-11-03T00:00:00Z' })).toBe(2 * DAY);
    expect(cycleMs({ decided_at: '2026-11-02T00:00:00Z', delivered_at: '2026-11-01T00:00:00Z' })).toBeNull();
  });
});

type Raw = { exec: (sql: string) => void };
const raw = (env: Env): Raw => (env.DB as unknown as { raw: Raw }).raw;

function finished(env: Env, n: number, now: number, type = 'feature'): void {
  for (let i = 0; i < n; i++) {
    const start = new Date(now - (20 + i) * DAY).toISOString();
    const end = new Date(now - (20 + i) * DAY + (i + 1) * DAY).toISOString();
    raw(env).exec(`INSERT INTO requests (project_id, type, title, priority, description, status, requester_email, requester_name, decided_at, delivered_at, created_at, updated_at)
      VALUES ('pad-order', '${type}', 'Xong ${i}', 'normal', 'Mẫu', 'accepted', 'x', 'x', '${start}', '${end}', '${start}', '${end}')`);
  }
  // Outside the window: it does not count.
  raw(env).exec(`INSERT INTO requests (project_id, type, title, priority, description, status, requester_email, requester_name, decided_at, delivered_at, created_at, updated_at)
    VALUES ('pad-order', 'feature', 'Cũ', 'normal', 'Mẫu', 'accepted', 'x', 'x', '2026-01-01T00:00:00Z', '2026-01-05T00:00:00Z', '2026-01-01T00:00:00Z', '2026-01-05T00:00:00Z')`);
}

describe('loadForecast', () => {
  it('reads finished cycles of the window and keeps the request visibility', async () => {
    const env = testEnv();
    const now = Date.now();
    finished(env, 9, now);
    const created = await createRequest(ctxOf(env, PARTNER), FEATURE);
    const owner = await loadForecast(ctxOf(env, OWNER), created.id, now);
    expect(owner.forecast).toMatchObject({ basis: 'project', sample_size: 9, elapsed_days: 0 });
    expect((await loadForecast(ctxOf(env, OTHER_PARTNER), created.id, now)).forecast).not.toBeNull();
    await expect(loadForecast(ctxOf(env, { ...PARTNER, org: 'other' }), created.id, now)).rejects.toBeInstanceOf(AppError);
  });

  it('hides the hub-wide count from a partner when the pool spans every project', async () => {
    const env = testEnv();
    const now = Date.now();
    finished(env, 9, now, 'bug');
    const created = await createRequest(ctxOf(env, PARTNER), FEATURE);
    expect((await loadForecast(ctxOf(env, OWNER), created.id, now)).forecast).toMatchObject({ basis: 'all', by_type: false, sample_size: 9 });
    expect((await loadForecast(ctxOf(env, PARTNER), created.id, now)).forecast).toMatchObject({ basis: 'all', sample_size: null });
    // A same-project pool keeps its count for the partner.
    finished(env, 9, now);
    expect((await loadForecast(ctxOf(env, PARTNER), created.id, now)).forecast).toMatchObject({ basis: 'project', sample_size: 9 });
  });

  it('gives null when the window has too few finished requests', async () => {
    const env = testEnv();
    finished(env, 3, Date.now());
    const created = await createRequest(ctxOf(env, PARTNER), FEATURE);
    expect((await loadForecast(ctxOf(env, OWNER), created.id)).forecast).toBeNull();
  });

  it('is served at GET /requests/:id/forecast', async () => {
    const env = testEnv({ ENVIRONMENT: 'dev', DEV_USER_EMAIL: 'owner@example.com', OWNER_EMAILS: 'owner@example.com' });
    finished(env, 8, Date.now());
    const created = await createRequest(ctxOf(env, PARTNER), FEATURE);
    const app = new Hono<{ Bindings: Env }>();
    app.onError((error, c) => c.json({ code: String(error) }, error instanceof AppError ? (error.status as 404) : 500));
    app.route('/', api);
    const response = await app.request(`/requests/${created.id}/forecast`, {}, env);
    expect(response.status).toBe(200);
    expect(((await response.json()) as { forecast: { sample_size: number } }).forecast.sample_size).toBe(8);
  });
});

describe('ForecastDto copies', () => {
  // web/ may import src/ only through @shared, so web/src/api.ts keeps its own copy of src/forecastDto.ts: the two
  // interface bodies must stay the same, field for field (comments and layout aside).
  const body = (path: string): string => {
    const text = readFileSync(new URL(path, import.meta.url), 'utf8');
    const start = text.indexOf('export interface ForecastDto {');
    expect(start).toBeGreaterThanOrEqual(0);
    const block = text.slice(start, text.indexOf('\n}', start) + 2);
    return block.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '').replace(/\s+/g, '');
  };
  it('keeps web/src/api.ts in step with src/forecastDto.ts', () => {
    expect(body('../web/src/api.ts')).toBe(body('../src/forecastDto.ts'));
  });
});
