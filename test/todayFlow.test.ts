import { describe, expect, it } from 'vitest';
import type { AutonomyMetrics, FlowReport } from '../web/src/api';
import { tVi } from '../web/src/i18n';
import { flowTiles } from '../web/src/pages/list/TodayFlow';

const wait = (hours: number) => ({ hours, count: hours ? 1 : 0, mean_hours: hours || null });
const metrics: AutonomyMetrics = {
  mttr: { n: 0, mean_hours: null, median_hours: null },
  rework: { closed: 8, reopened: 2, sent_back: 1, rate: 0.25 },
  waiting: { owner: wait(3), partner: wait(30), hub: wait(0), scheduled: wait(0) },
  lead_time: { n: 8, median_hours: 10, p90_hours: 72 },
  ai_cost: { closed: 8, ai_cost_vnd: 0, per_completed_vnd: null, ai_usage_usd: null, usd_per_completed: null },
  self_accept: { deliveries: 8, direct_complete: 0, ai_acceptor: 0, ai_accepted: 0, rate: null },
};

/** RT-0862 criterion 4: the "Hôm nay" tiles read the autonomy maths of the last 7 days. */
describe('Today flow tiles', () => {
  it('shows waits by party (requester includes needs-info time), p90 lead time and the sent-back rate', () => {
    const flow: FlowReport = { days: 7, start: '', end: '', metrics, needs_info_hours: 12 };
    expect(flowTiles(flow).map((t) => [tVi(t.label), t.value])).toEqual([
      ['Chờ bên gửi', '42 giờ'],
      ['Chờ hub', '0 giờ'],
      ['Chờ chủ dự án', '3 giờ'],
      ['Lead time p90', '3 ngày'],
      ['Tỉ lệ trả lại', '25%'],
    ]);
  });

  it('shows a dash when nothing closed in the week', () => {
    const flow: FlowReport = { days: 7, start: '', end: '', metrics: { ...metrics, rework: { closed: 0, reopened: 0, sent_back: 0, rate: null }, lead_time: { n: 0, median_hours: null, p90_hours: null } }, needs_info_hours: 0 };
    const tiles = flowTiles(flow);
    expect(tiles.find((t) => t.id === 'rework')!.value).toBe('—');
    expect(tiles.find((t) => t.id === 'lead')!.value).toBe('—');
  });
});
