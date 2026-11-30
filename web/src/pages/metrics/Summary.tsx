import { METRIC_IDS, type MetricId, type PerformanceReport, type Rating } from '@shared';
import { Icon } from '../../components/Icon';
import { dayTime, vnd } from '../../components/ui';
import { bandsText, dateText, duration, metricValue } from './format';
import { RatingBadge } from './Performance';
import { Bi } from '../../i18n/Bi';
import type { Key } from '../../i18n';

const ORDER: Rating[] = ['elite', 'high', 'medium', 'low'];

/** Plain sentences of what went well and what needs attention, from the ratings. */
function highlights(report: PerformanceReport): { good: MetricId[]; weak: MetricId[] } {
  const rated = METRIC_IDS.filter((id) => report.metrics[id].rating !== null);
  return {
    good: rated.filter((id) => ['elite', 'high'].includes(report.metrics[id].rating!)),
    weak: rated.filter((id) => ['medium', 'low'].includes(report.metrics[id].rating!))
      .sort((a, b) => ORDER.indexOf(report.metrics[b].rating!) - ORDER.indexOf(report.metrics[a].rating!)),
  };
}

/** One page for the partner: period, the headline figures with their rating and limits; prints or saves as PDF from the browser. */
export function Summary({ report, projectName }: { report: PerformanceReport; projectName: string }) {
  const { good, weak } = highlights(report);
  const { counts, waiting, cost } = report;
  return (
    <article className="card summary">
      <header className="summary-head">
        <div>
          <p className="eyebrow"><Bi k="sum.title" /></p>
          <h2>{projectName}</h2>
          <p className="hint"><Bi k="sum.period" vars={{ from: dateText(report.from), to: dateText(report.to), at: dayTime(report.generated_at) }} /></p>
        </div>
        <button type="button" className="btn no-print" onClick={() => window.print()}>
          <Icon name="doc" size={16} /><Bi k="sum.print" />
        </button>
      </header>

      <p className="summary-lead">
        Trong kỳ có <b>{counts.created}</b> yêu cầu mới, <b>{counts.delivered}</b> yêu cầu được bàn giao và <b>{counts.accepted}</b> yêu cầu hoàn tất.
        Thời gian xử lý trung vị là <b>{duration(report.metrics.cycle_time.value)}</b>, {' '}
        <b>{metricValue('on_time_planned', report.metrics.on_time_planned.value)}</b> yêu cầu có hẹn được bàn giao đúng hẹn và {' '}
        <b>{metricValue('first_pass', report.metrics.first_pass.value)}</b> được nghiệm thu ngay lần đầu.
        {' '}Thời gian chờ: chủ dự án {duration(waiting.owner.hours)}, bên yêu cầu {duration(waiting.partner.hours)}.
        {cost && cost.avg_vnd !== null && <> Chi phí trung bình theo công đã ghi: <b>{vnd(cost.avg_vnd)}</b> mỗi yêu cầu.</>}
      </p>

      {(good.length > 0 || weak.length > 0) && (
        <div className="summary-notes">
          {good.length > 0 && <div><h3><Bi k="sum.good" /></h3><ul>{good.map((id) => <li key={id}><Bi k={`metric.${id}` as Key} />: {metricValue(id, report.metrics[id].value)}</li>)}</ul></div>}
          {weak.length > 0 && <div><h3><Bi k="sum.weak" /></h3><ul>{weak.map((id) => <li key={id}><Bi k={`metric.${id}` as Key} />: {metricValue(id, report.metrics[id].value)}</li>)}</ul></div>}
        </div>
      )}

      <div className="table-wrap">
        <table className="table summary-table">
          <thead><tr><th><Bi k="sum.metricCol" /></th><th className="r"><Bi k="sum.value" /></th><th><Bi k="sum.rating" /></th><th><Bi k="sum.bands" /></th></tr></thead>
          <tbody>
            {METRIC_IDS.map((id) => (
              <tr key={id}>
                <td><Bi k={`metric.${id}` as Key} /><div className="hint"><Bi k="sum.samples" vars={{ n: report.metrics[id].n }} /></div></td>
                <td className="r">{metricValue(id, report.metrics[id].value)}</td>
                <td><RatingBadge rating={report.metrics[id].rating} /></td>
                <td className="hint">{bandsText(id)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="hint">
        Mốc xếp hạng dựa trên DORA 2024, điều chỉnh cho công việc theo yêu cầu. Mọi số liệu tính từ lịch sử thật của từng yêu cầu;
        chi phí chỉ dùng công đã ghi, không dùng ước tính. Hệ thống chưa ghi điểm hài lòng nên dùng tỉ lệ nghiệm thu ngay lần đầu thay thế.
      </p>
    </article>
  );
}
