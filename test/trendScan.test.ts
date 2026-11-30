import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CERT_WARN_DAYS, D1_LIMIT_BYTES, MIN_SAMPLES, NO_TLS, STORAGE_SHARE, TREND_PROJECT, judge, linearForecast, runTrendScan, vnDay,
} from '../src/services/trendScan';
import { testEnv } from './d1';

/** RT-0522 / ADR 0097: daily samples, a 7-day linear forecast, one preventive request per crossing signal. */

const GB = 1024 ** 3;
// 2026-11-21 10:00 Vietnam time.
const T0 = Date.parse('2026-11-21T03:00:00Z');
const DAY = 86_400_000;

async function hubEnv() {
  const env = testEnv();
  await env.DB.prepare(
    `INSERT INTO projects (id, name, org, description, repo_path, active, sort, created_at)
     VALUES (?, 'Request Tracking', 'sr', '', '~/Projects/request-tracking', 1, 50, '2026-11-01T00:00:00.000Z')`,
  ).bind(TREND_PROJECT).run();
  return env;
}

const seed = async (env: ReturnType<typeof testEnv>, metric: string, days: Array<[string, number | null]>) => {
  for (const [day, value] of days) {
    await env.DB.prepare("INSERT INTO trend_samples (metric, day, value, note, taken_at) VALUES (?, ?, ?, '', ?)").bind(metric, day, value, `${day}T00:00:00Z`).run();
  }
};

const hubRequests = async (env: ReturnType<typeof testEnv>) =>
  (await env.DB.prepare('SELECT id, title, status, origin FROM requests WHERE project_id = ?').bind(TREND_PROJECT).all<{ id: number; title: string; status: string; origin: string }>()).results;

afterEach(() => vi.restoreAllMocks());

describe('forecast', () => {
  it('fits a straight line and projects it seven days ahead', () => {
    const samples = [{ day: '2026-11-18', value: 1 }, { day: '2026-11-19', value: 2 }, { day: '2026-11-20', value: 3 }];
    const { slope, forecast } = linearForecast(samples, '2026-11-20');
    expect(slope).toBeCloseTo(1);
    expect(forecast).toBeCloseTo(10);
  });

  it('forecasts nothing with fewer than MIN_SAMPLES samples', () => {
    expect(MIN_SAMPLES).toBe(3);
    const two = [{ day: '2026-11-19', value: 9 }, { day: '2026-11-20', value: 99 }];
    expect(judge('incidents_per_day', two, '2026-11-20', 10)).toMatchObject({ verdict: 'not_enough_data', samples: 2 });
  });

  it('does not cross on a falling line that stays under the threshold', () => {
    const falling = [{ day: '2026-11-18', value: 8 }, { day: '2026-11-19', value: 7 }, { day: '2026-11-20', value: 6 }];
    expect(judge('incidents_per_day', falling, '2026-11-20', 10).verdict).toBe('ok');
  });
});

describe('runTrendScan', () => {
  it('runs once per Vietnam day, and again right after Vietnam midnight', async () => {
    const env = await hubEnv();
    const lateEvening = Date.parse('2026-11-20T16:59:00Z'); // 23:59 on 20/11 in Vietnam
    expect(vnDay(lateEvening)).toBe('2026-11-20');
    expect((await runTrendScan(env, lateEvening)).skipped).toBeUndefined();
    expect((await runTrendScan(env, lateEvening + 30_000)).skipped).toBe('not_due');
    const midnight = Date.parse('2026-11-20T17:00:00Z'); // 00:00 on 21/11 in Vietnam, still 20/11 in UTC
    const next = await runTrendScan(env, midnight);
    expect(next.skipped).toBeUndefined();
    expect(next.day).toBe('2026-11-21');
  });

  it('keeps what it cannot read unknown: stored as no value, never zero, no error and no request', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const env = await hubEnv();
    const result = await runTrendScan(env, T0);
    const byMetric = Object.fromEntries(result.metrics.map((m) => [m.metric, m]));
    // The test D1 reports no meta.size_after and the fake R2 cannot list; the hub has no certificate source.
    expect(byMetric.d1_bytes).toMatchObject({ verdict: 'unknown', why: expect.stringContaining('size_after') });
    expect(byMetric.r2_bytes).toMatchObject({ verdict: 'unknown' });
    expect(byMetric.tls_days_left).toMatchObject({ verdict: 'unknown', why: NO_TLS });
    expect(byMetric.api_error_rate).toMatchObject({ verdict: 'unknown' }); // a quiet day says nothing
    expect(byMetric.cloud_month_usd).toMatchObject({ verdict: 'unknown' });
    const stored = await env.DB.prepare("SELECT value, note FROM trend_samples WHERE metric = 'd1_bytes'").first<{ value: number | null; note: string }>();
    expect(stored).toMatchObject({ value: null, note: expect.stringContaining('size_after') });
    // Known zero stays a zero, but one sample is not enough for a forecast.
    expect(byMetric.incidents_per_day).toMatchObject({ verdict: 'not_enough_data', samples: 1 });
    expect(result.errors).toEqual([]);
    expect(result.filed).toEqual([]);
    expect(errors).not.toHaveBeenCalled();
    expect(await hubRequests(env)).toHaveLength(0);
  });

  it('opens one preventive request when the 7-day forecast crosses, and not a second while it is open', async () => {
    const env = await hubEnv();
    const limit = D1_LIMIT_BYTES * STORAGE_SHARE;
    // Rising ~0.5 GB a day towards the 8 GB threshold; an unknown day in the middle is skipped, not read as zero.
    await seed(env, 'd1_bytes', [['2026-11-17', 3.5 * GB], ['2026-11-18', 4 * GB], ['2026-11-19', null], ['2026-11-20', 5 * GB]]);
    const deps = { d1Size: async () => ({ value: 5.5 * GB }) };
    const first = await runTrendScan(env, T0, deps);
    const d1 = first.metrics.find((m) => m.metric === 'd1_bytes');
    expect(d1).toMatchObject({ verdict: 'crosses', samples: 4 });
    expect(d1!.forecast!).toBeGreaterThan(limit);
    expect(first.filed).toEqual([{ metric: 'd1_bytes', request: expect.stringMatching(/^RT-\d{4}$/), duplicate: false }]);
    const filed = await hubRequests(env);
    expect(filed).toHaveLength(1);
    expect(filed[0]).toMatchObject({ title: 'Dự báo: cơ sở dữ liệu D1 sắp đầy', status: 'submitted', origin: 'ai_self' });

    const second = await runTrendScan(env, T0 + DAY, { d1Size: async () => ({ value: 6 * GB }) });
    expect(second.open).toEqual(['d1_bytes']);
    expect(second.filed).toEqual([]);
    expect(await hubRequests(env)).toHaveLength(1);

    // Once it is closed, a still-crossing forecast files again.
    await env.DB.prepare("UPDATE requests SET status = 'accepted' WHERE id = ?").bind(filed[0]!.id).run();
    const third = await runTrendScan(env, T0 + 2 * DAY, { d1Size: async () => ({ value: 6.5 * GB }) });
    expect(third.filed).toHaveLength(1);
    expect(await hubRequests(env)).toHaveLength(2);
  });

  it('opens a request for a certificate expiring within 14 days, from one reading', async () => {
    const env = await hubEnv();
    const hosts: string[][] = [];
    const result = await runTrendScan(env, T0, { certDays: async (_env, h) => { hosts.push(h); return { value: CERT_WARN_DAYS - 3 }; } });
    expect(hosts).toEqual([['rt.test']]);
    expect(result.metrics.find((m) => m.metric === 'tls_days_left')).toMatchObject({ verdict: 'crosses', value: CERT_WARN_DAYS - 3 });
    expect(result.filed.map((f) => f.metric)).toEqual(['tls_days_left']);
  });

  it('logs a failing probe and goes on with the others', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const env = await hubEnv();
    const result = await runTrendScan(env, T0, { d1Size: async () => { throw new Error('D1 meta read failed'); } });
    expect(result.errors).toEqual([{ metric: 'd1_bytes', error: expect.stringContaining('D1 meta read failed') }]);
    expect(result.metrics.map((m) => m.metric)).toContain('incidents_per_day');
  });
});
