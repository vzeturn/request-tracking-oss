import { METRIC_BANDS, UNRATED_METHODS, type MetricId, type PerformanceReport, type Rating, type WaitSide } from '@shared';
import { vnd } from '../../components/ui';
import { bandsText, dateText, duration, metricValue, ratingText } from './format';
import { TrendChart } from './TrendChart';
import { Bi } from '../../i18n/Bi';
import { t, tVi, type Key } from '../../i18n';

export function RatingBadge({ rating }: { rating: Rating | null }) {
  return <span className={`rate rate-${rating ?? 'none'}`}>{ratingText(rating)}</span>;
}

function MetricCard({ id, report }: { id: MetricId; report: PerformanceReport }) {
  const band = METRIC_BANDS[id];
  const m = report.metrics[id];
  const unitKey: Key = band.unit === 'per_week' && id === 'delivery_frequency' ? 'perf.deliveries' : 'perf.requests';
  const p85 = band.unit === 'hours' && m.p85 != null ? ` · P85 ${duration(m.p85)}` : '';
  return (
    <article className={`metric rated-${m.rating ?? 'none'}`}>
      <header>
        <h3><Bi k={`metric.${id}` as Key} /></h3>
        <RatingBadge rating={m.rating} />
      </header>
      <div className="metric-value num">{metricValue(id, m.value)}</div>
      <div className="hint"><Bi k="perf.basedOn" vars={{ n: m.n, unit: t(unitKey) }} viVars={{ n: m.n, unit: tVi(unitKey) }} />{p85}</div>
      <details className="metric-method">
        <summary><Bi k="perf.how" /></summary>
        <p>{band.method}</p>
        <p><b><Bi k="perf.bands" /></b> {bandsText(id)}. {band.explain}</p>
      </details>
    </article>
  );
}

const GROUPS: { title: Key; lead: Key; ids: MetricId[] }[] = [
  { title: 'perf.g.flow', lead: 'perf.g.flowLead', ids: ['lead_time', 'cycle_time', 'throughput', 'wip_weeks', 'waiting_share'] },
  { title: 'perf.g.dora', lead: 'perf.g.doraLead', ids: ['delivery_frequency', 'approve_to_deliver', 'rework_rate', 'restore_time'] },
  { title: 'perf.g.quality', lead: 'perf.g.qualityLead', ids: ['on_time_planned', 'on_time_desired', 'first_pass'] },
];

function WaitRow({ label, side }: { label: Key; side: WaitSide }) {
  return (
    <div className="dr tight">
      <div className="m"><div className="t"><Bi k={label} /></div><div className="sub"><Bi k="perf.waitSub" vars={{ n: side.count, median: duration(side.median_hours) }} /></div></div>
      <div className="amt num">{duration(side.hours)}</div>
    </div>
  );
}

export function PerformanceView({ report }: { report: PerformanceReport }) {
  const { waiting, cost, series } = report;
  return (
    <>
      <div className="kpis cols-3 perf-kpis">
        <div className="kpi static k-submitted"><span className="n num">{report.counts.created}</span><span className="t"><Bi k="perf.kNew" /></span></div>
        <div className="kpi static k-delivered"><span className="n num">{report.counts.delivered}</span><span className="t"><Bi k="perf.kDelivered" /></span></div>
        <div className="kpi static k-accepted"><span className="n num">{report.counts.accepted}</span><span className="t"><Bi k="perf.kAccepted" /></span></div>
        <div className="kpi static k-in_progress" title={UNRATED_METHODS.wip_now}><span className="n num">{report.wip_now}</span><span className="t"><Bi k="perf.kWip" /></span></div>
      </div>

      {GROUPS.map((g) => (
        <section key={g.title} className="perf-section">
          <div className="perf-head"><h2><Bi k={g.title} /></h2><p className="hint"><Bi k={g.lead} /></p></div>
          <div className="metric-grid">{g.ids.map((id) => <MetricCard key={id} id={id} report={report} />)}</div>
        </section>
      ))}

      <div className="perf-split">
        <section className="card">
          <div className="card-head"><h2><Bi k="perf.waitBySide" /></h2></div>
          <WaitRow label="perf.w.owner" side={waiting.owner} />
          <WaitRow label="perf.w.partner" side={waiting.partner} />
          <WaitRow label="perf.w.scheduled" side={waiting.scheduled} />
          <WaitRow label="perf.w.session" side={waiting.session} />
          <WaitRow label="perf.w.hub" side={waiting.hub} />
          <p className="hint card-note">{UNRATED_METHODS.waiting}</p>
        </section>
        {cost && (
          <section className="card">
            <div className="card-head"><h2><Bi k="perf.costPer" /></h2></div>
            <div className="dr tight"><div className="m"><div className="t"><Bi k="perf.avg" /></div><div className="sub"><Bi k="perf.costSub" vars={{ median: vnd(cost.median_vnd), hours: duration(cost.avg_hours) }} /></div></div><div className="amt num">{vnd(cost.avg_vnd)}</div></div>
            <div className="dr tight"><div className="m"><div className="t"><Bi k="perf.totalLogged" /></div><div className="sub"><Bi k="perf.withLogs" vars={{ n: cost.with_logs, total: cost.delivered }} /></div></div><div className="amt num">{vnd(cost.total_vnd)}</div></div>
            <p className="hint card-note">{UNRATED_METHODS.cost}</p>
          </section>
        )}
      </div>

      <section className="perf-section">
        <div className="perf-head"><h2><Bi k="perf.trend" /></h2><p className="hint"><Bi k="perf.trendLead" /></p></div>
        <div className="trend-grid">
          <TrendChart title="perf.kAccepted" points={series} value={(p) => p.accepted} format={(v) => t('perf.nRequests', { n: v ?? 0 })} />
          <TrendChart title="perf.tDeliveries" points={series} value={(p) => p.deliveries} format={(v) => t('perf.nTimes', { n: v ?? 0 })} />
          <TrendChart title="perf.tCycle" points={series} value={(p) => p.median_cycle_hours} format={duration} />
          <TrendChart title="perf.tWip" points={series} value={(p) => p.wip_end} format={(v) => t('perf.nRequests', { n: v ?? 0 })} />
        </div>
        <div className="card table-wrap">
          <table className="table">
            <thead><tr><th><Bi k="mx.week" /></th><th className="r"><Bi k="perf.kAccepted" /></th><th className="r"><Bi k="perf.delivered" /></th><th className="r"><Bi k="perf.rework" /></th><th className="r"><Bi k="perf.wip" /></th><th className="r"><Bi k="perf.cycleMed" /></th><th className="r"><Bi k="perf.leadMed" /></th></tr></thead>
            <tbody>
              {series.map((p) => (
                <tr key={p.week}>
                  <td className="num">{dateText(p.week)}</td><td className="r">{p.accepted}</td><td className="r">{p.deliveries}</td>
                  <td className="r">{p.reworked}</td><td className="r">{p.wip_end}</td>
                  <td className="r">{duration(p.median_cycle_hours)}</td><td className="r">{duration(p.median_lead_hours)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <p className="hint"><Bi k="perf.tvNote" /> {UNRATED_METHODS.no_rating}</p>
      </section>
    </>
  );
}
