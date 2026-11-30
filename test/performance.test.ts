import { describe, expect, it } from 'vitest';
import { METRIC_BANDS, METRIC_IDS, rateMetric } from '../src/shared';
import { performanceReport, parseRange } from '../src/services/performance';
import {
  DAY, HOUR, buildHistory, computePerformance, median, percentile, statusAt, weekStart,
  type PerfEventRow, type PerfRequestRow,
} from '../src/services/performanceCalc';
import { OWNER, PARTNER, VIEWER, ctxOf, testEnv } from './d1';

const T0 = Date.parse('2026-11-02T01:00:00.000Z'); // Monday 08:00 in Vietnam
const at = (hours: number): string => new Date(T0 + hours * HOUR).toISOString();
const req = (id: number, extra: Partial<PerfRequestRow> = {}): PerfRequestRow => ({
  id, type: 'feature', created_at: at(0), started_at: null, delivered_at: null, planned_date: null, desired_date: null, ...extra,
});
const ev = (request_id: number, kind: string, hours: number, detail = ''): PerfEventRow => ({ request_id, kind, detail, created_at: at(hours) });

/** submitted at 0 → approved at 2 → started at 4 → delivered at 28 → accepted at 52 */
const smooth = (id: number): PerfEventRow[] => [
  ev(id, 'action:approve', 2, 'Chờ duyệt → Đã duyệt, chờ xử lý'),
  ev(id, 'action:start', 4, 'Đã duyệt, chờ xử lý → Đang xử lý'),
  ev(id, 'action:deliver', 28, 'Đang xử lý → Đã bàn giao, chờ nghiệm thu'),
  ev(id, 'action:accept', 52, 'Đã bàn giao, chờ nghiệm thu → Hoàn tất'),
];

const window = { start: T0 - DAY, end: T0 + 14 * DAY, now: T0 + 20 * DAY, billing: true, logs: [] };

describe('rating bands', () => {
  it('has thresholds and a Vietnamese explanation and method for every metric, ordered by direction', () => {
    for (const id of METRIC_IDS) {
      const b = METRIC_BANDS[id];
      expect(b.explain.length).toBeGreaterThan(10);
      expect(b.method.length).toBeGreaterThan(10);
      if (b.better === 'lower') expect(b.elite < b.high && b.high < b.medium).toBe(true);
      else expect(b.elite > b.high && b.high > b.medium).toBe(true);
    }
  });

  it('rates lower-is-better and higher-is-better metrics at the band edges', () => {
    expect(rateMetric('cycle_time', 24)).toBe('elite');
    expect(rateMetric('cycle_time', 25)).toBe('high');
    expect(rateMetric('cycle_time', 336)).toBe('medium');
    expect(rateMetric('cycle_time', 337)).toBe('low');
    expect(rateMetric('on_time_planned', 0.95)).toBe('elite');
    expect(rateMetric('on_time_planned', 0.9)).toBe('high');
    expect(rateMetric('on_time_planned', 0.7)).toBe('medium');
    expect(rateMetric('on_time_planned', 0.69)).toBe('low');
    expect(rateMetric('rework_rate', 0)).toBe('elite');
    expect(rateMetric('delivery_frequency', 0.1)).toBe('low');
    expect(rateMetric('lead_time', null)).toBeNull();
  });
});

describe('helpers', () => {
  it('computes median and nearest-rank percentile', () => {
    expect(median([])).toBeNull();
    expect(median([3, 1, 2])).toBe(2);
    expect(median([4, 1, 2, 3])).toBe(2.5);
    expect(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 85)).toBe(9);
  });

  it('starts weeks on Monday in Vietnam time', () => {
    // Sunday 2026-11-08 23:30 in Vietnam still belongs to the week of Monday 2026-11-02.
    expect(new Date(weekStart(Date.parse('2026-11-08T16:30:00Z'))).toISOString()).toBe('2026-11-01T17:00:00.000Z');
    expect(new Date(weekStart(Date.parse('2026-11-08T17:30:00Z'))).toISOString()).toBe('2026-11-08T17:00:00.000Z');
  });

  it('reads the status at any moment from the events, owner-direct requests starting approved', () => {
    const h = buildHistory(req(1), smooth(1), window.now);
    expect(statusAt(h, T0 + 3 * HOUR)).toBe('approved');
    expect(statusAt(h, T0 + 30 * HOUR)).toBe('delivered');
    expect(h.accepted).toBe(T0 + 52 * HOUR);
    const direct = buildHistory(req(2), [ev(2, 'created_owner_direct', 0)], window.now);
    expect(statusAt(direct, T0 + HOUR)).toBe('approved');
    expect(direct.approved).toBe(T0);
  });
});

describe('computePerformance', () => {
  it('measures flow: lead, cycle, throughput, WIP and approve→deliver', () => {
    const r = computePerformance({
      ...window,
      requests: [req(1), req(2), req(3)],
      events: [...smooth(1), ...smooth(2).map((e) => ({ ...e, request_id: 2 })), ev(3, 'action:approve', 5, 'Chờ duyệt → Đã duyệt, chờ xử lý')],
    });
    expect(r.metrics.lead_time.value).toBe(52);
    expect(r.metrics.lead_time.rating).toBe('elite');
    expect(r.metrics.cycle_time.value).toBe(24);
    expect(r.metrics.approve_to_deliver.value).toBe(26);
    expect(r.metrics.approve_to_deliver.rating).toBe('high');
    expect(r.metrics.throughput.n).toBe(2);
    expect(r.metrics.throughput.value).toBeCloseTo(2 / (15 / 7));
    expect(r.wip_now).toBe(1);
    expect(r.metrics.delivery_frequency.n).toBe(2);
    expect(r.counts).toEqual({ created: 3, delivered: 2, accepted: 2 });
  });

  it('counts rework and first-pass acceptance', () => {
    const reworked: PerfEventRow[] = [
      ev(2, 'action:approve', 1, 'Chờ duyệt → Đã duyệt, chờ xử lý'),
      ev(2, 'action:start', 2, 'Đã duyệt, chờ xử lý → Đang xử lý'),
      ev(2, 'action:deliver', 10, 'Đang xử lý → Đã bàn giao, chờ nghiệm thu'),
      ev(2, 'action:reopen', 20, 'Đã bàn giao, chờ nghiệm thu → Đang xử lý'),
      ev(2, 'action:deliver', 30, 'Đang xử lý → Đã bàn giao, chờ nghiệm thu'),
      ev(2, 'action:accept', 40, 'Đã bàn giao, chờ nghiệm thu → Hoàn tất'),
    ];
    const r = computePerformance({ ...window, requests: [req(1), req(2)], events: [...smooth(1), ...reworked] });
    expect(r.metrics.rework_rate.value).toBe(0.5);
    expect(r.metrics.rework_rate.rating).toBe('low');
    expect(r.metrics.first_pass.value).toBe(0.5);
    expect(r.metrics.delivery_frequency.n).toBe(3);
    // Cycle time ends at the first delivery, not the redelivery.
    expect(r.metrics.cycle_time.value).toBe(16);
  });

  it('treats a self-checked delivery that closed the request as accepted', () => {
    const r = computePerformance({
      ...window, requests: [req(1)],
      events: [
        ev(1, 'created_owner_direct', 0),
        ev(1, 'action:start', 1, 'Đã duyệt, chờ xử lý → Đang xử lý'),
        ev(1, 'action:deliver', 5, 'Đang xử lý → Hoàn tất (đã tự kiểm tra)'),
      ],
    });
    expect(r.counts.accepted).toBe(1);
    expect(r.metrics.lead_time.value).toBe(5);
    expect(r.metrics.approve_to_deliver.value).toBe(5);
  });

  it('splits waiting time by side and rates the share of working time spent waiting on people', () => {
    const events: PerfEventRow[] = [
      ev(1, 'action:approve', 0, 'Chờ duyệt → Đã duyệt, chờ xử lý'),
      ev(1, 'action:start', 0, 'Đã duyệt, chờ xử lý → Đang xử lý'),
      ev(1, 'waiting', 10, 'Chờ chủ dự án: cần quyền truy cập'),
      ev(1, 'answered', 14, 'Đã trả lời phần đang chờ; AI sẽ làm tiếp'),
      ev(1, 'waiting', 20, 'Chờ bên yêu cầu: gửi mẫu hóa đơn'),
      ev(1, 'waiting', 26, 'Đã đặt lịch: chờ duyệt cửa hàng (dự kiến tiếp tục …)'),
      ev(1, 'resumed', 30, 'Tiếp tục xử lý'),
      ev(1, 'action:deliver', 40, 'Đang xử lý → Đã bàn giao, chờ nghiệm thu'),
    ];
    const r = computePerformance({ ...window, requests: [req(1)], events });
    expect(r.waiting.owner).toEqual({ hours: 4, count: 1, median_hours: 4 });
    expect(r.waiting.partner.hours).toBe(6);
    expect(r.waiting.scheduled.hours).toBe(4);
    expect(r.metrics.waiting_share.value).toBe(10 / 40);
    expect(r.metrics.waiting_share.rating).toBe('high');
  });

  it('measures bug restore time and on-time rates against planned and desired dates (Vietnam dates)', () => {
    const bug = req(1, { type: 'bug', planned_date: '2026-11-03', desired_date: '2026-11-02' });
    const r = computePerformance({
      ...window, requests: [bug],
      // Delivered 2026-11-03 06:00 in Vietnam: on the planned date, a day after the wished date.
      events: [ev(1, 'action:approve', 1), ev(1, 'action:start', 2), ev(1, 'action:deliver', 22)],
    });
    expect(r.metrics.restore_time.value).toBe(22);
    expect(r.metrics.restore_time.rating).toBe('high');
    expect(r.metrics.on_time_planned).toMatchObject({ value: 1, n: 1, rating: 'elite' });
    expect(r.metrics.on_time_desired).toMatchObject({ value: 0, n: 1, rating: 'low' });
  });

  it('prices requests from logged work only and leaves cost out for viewers without billing', () => {
    const input = {
      ...window, requests: [req(1), req(2), req(3)],
      events: [...smooth(1), ...smooth(2).map((e) => ({ ...e, request_id: 2 })), ...smooth(3).map((e) => ({ ...e, request_id: 3 }))],
      logs: [{ request_id: 1, hours: 2, amount_vnd: 400_000 }, { request_id: 2, hours: 4, amount_vnd: 800_000 }],
    };
    expect(computePerformance(input).cost).toEqual({
      delivered: 3, with_logs: 2, total_vnd: 1_200_000, avg_vnd: 600_000, median_vnd: 600_000, avg_hours: 3,
    });
    expect(computePerformance({ ...input, billing: false }).cost).toBeNull();
  });

  it('builds a weekly series with WIP at each week end', () => {
    const r = computePerformance({ ...window, requests: [req(1)], events: smooth(1) });
    expect(r.series[0]?.week).toBe('2026-10-26');
    expect(r.series[1]).toMatchObject({ week: '2026-11-02', deliveries: 1, accepted: 1, wip_end: 0, median_cycle_hours: 24 });
    expect(r.series).toHaveLength(4);
  });

  it('gives no rating when there is nothing to measure', () => {
    const r = computePerformance({ ...window, requests: [], events: [] });
    expect(r.metrics.lead_time).toMatchObject({ value: null, n: 0, rating: null });
    expect(r.metrics.wip_weeks.rating).toBe('elite');
  });
});

describe('performanceReport', () => {
  it('defaults to twelve weeks and rejects bad ranges', () => {
    const now = Date.parse('2026-11-18T05:00:00Z');
    expect(parseRange({}, now)).toMatchObject({ from: '2026-08-27', to: '2026-11-18' });
    expect(() => parseRange({ from: '2026-11-10', to: '2026-11-01' }, now)).toThrow();
    expect(() => parseRange({ from: '2025-01-01', to: '2026-11-01' }, now)).toThrow();
    expect(() => parseRange({ to: '18/11/2026' }, now)).toThrow();
  });

  it('scopes partners to their organisation and filters by project', async () => {
    const env = testEnv();
    const db = (env.DB as unknown as { raw: { exec: (sql: string) => void } }).raw;
    const now = new Date();
    const iso = (h: number): string => new Date(now.getTime() - h * HOUR).toISOString();
    const insert = (id: number, project: string): void => db.exec(
      `INSERT INTO requests (id, project_id, type, title, priority, description, requester_email, requester_name, status, created_at, updated_at, delivered_at)
       VALUES (${id}, '${project}', 'feature', 'Yêu cầu ${id}', 'normal', 'Mô tả đủ dài cho yêu cầu', 'a@x.vn', 'A', 'delivered', '${iso(50)}', '${iso(1)}', '${iso(2)}');
       INSERT INTO events (request_id, actor, actor_kind, kind, detail, created_at) VALUES
         (${id}, 'o', 'owner', 'action:approve', 'Chờ duyệt → Đã duyệt, chờ xử lý', '${iso(40)}'),
         (${id}, 'o', 'owner', 'action:start', 'Đã duyệt, chờ xử lý → Đang xử lý', '${iso(30)}'),
         (${id}, 'o', 'owner', 'action:deliver', 'Đang xử lý → Đã bàn giao, chờ nghiệm thu', '${iso(2)}');
       INSERT INTO work_logs (request_id, project_id, month, kind, description, hours, amount_vnd, created_by, created_at)
         VALUES (${id}, '${project}', '2026-11', 'labor', 'Làm', 1, 250000, 'o', '${iso(3)}');`,
    );
    insert(1, 'pad-order');
    insert(2, 'site-backup');

    const owner = await performanceReport(ctxOf(env, OWNER));
    expect(owner.counts.delivered).toBe(2);
    expect(owner.cost?.total_vnd).toBe(500_000);
    const partner = await performanceReport(ctxOf(env, PARTNER));
    expect(partner.counts.delivered).toBe(1);
    expect(partner.cost?.with_logs).toBe(1);
    expect(partner.metrics.cycle_time.value).toBeCloseTo(28);
    const filtered = await performanceReport(ctxOf(env, OWNER), { project: 'site-backup' });
    expect(filtered.counts.delivered).toBe(1);
    // A viewer of another organisation (none here) sees nothing; an Acme viewer sees Acme only.
    const viewer = await performanceReport(ctxOf(env, VIEWER), { project: 'site-backup' });
    expect(viewer.counts.delivered).toBe(0);
  });
});
