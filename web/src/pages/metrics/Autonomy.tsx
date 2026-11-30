import { useQuery } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { api, type AutonomyMetrics } from '../../api';
import { Empty, Failed, Loading } from '../../components/ui';
import { Bi } from '../../i18n/Bi';
import { both, t, type Key } from '../../i18n';

const num = (v: number | null, digits = 1): string => (v === null ? '—' : v.toLocaleString('vi-VN', { maximumFractionDigits: digits }));
const pct = (v: number | null): string => (v === null ? '—' : `${Math.round(v * 100)}%`);
const vnd = (v: number | null): string => (v === null ? '—' : `${Math.round(v).toLocaleString('vi-VN')} ₫`);
const day = (iso: string): string => new Date(Date.parse(iso) + 7 * 3600_000).toISOString().slice(5, 10).split('-').reverse().join('/');
const SIDES = [['owner', 'aut.sOwner'], ['partner', 'aut.sPartner'], ['hub', 'aut.sHub'], ['scheduled', 'aut.sScheduled']] as const satisfies readonly (readonly [string, Key])[];
/** Column names by definition id; the server's Vietnamese label stays the fallback for an id added later. */
const COL: Record<string, Key> = { mttr: 'aut.cMttr', rework: 'aut.cRework', waiting: 'aut.cWaiting', lead_time: 'aut.cLead', ai_cost: 'aut.cAiCost', self_accept: 'aut.cSelf' };
const colName = (d: { id: string; label: string }): ReactNode => (COL[d.id] ? <Bi k={COL[d.id]!} /> : d.label);

const COLUMNS: { id: string; cell: (m: AutonomyMetrics) => ReactNode }[] = [
  { id: 'mttr', cell: (m) => <>{num(m.mttr.mean_hours)} giờ TB<div className="sub">TV {num(m.mttr.median_hours)} · {m.mttr.n} sự cố</div></> },
  { id: 'rework', cell: (m) => <>{pct(m.rework.rate)}<div className="sub">{m.rework.reopened}/{m.rework.closed} mở lại · AI gửi trả {m.rework.sent_back}</div></> },
  { id: 'waiting', cell: (m) => <>{SIDES.map(([k, label]) => <div key={k} className="sub"><Bi k={label} />: {num(m.waiting[k].hours)} giờ · TB {num(m.waiting[k].mean_hours)} · {m.waiting[k].count}</div>)}</> },
  { id: 'lead_time', cell: (m) => <>TV {num(m.lead_time.median_hours)} giờ<div className="sub">p90 {num(m.lead_time.p90_hours)} · {m.lead_time.n} yêu cầu</div></> },
  { id: 'ai_cost', cell: (m) => <>{vnd(m.ai_cost.per_completed_vnd)}<div className="sub">{vnd(m.ai_cost.ai_cost_vnd)} / {m.ai_cost.closed} xong{m.ai_cost.ai_usage_usd !== null ? ` · hub $${num(m.ai_cost.ai_usage_usd, 3)}` : ''}</div></> },
  { id: 'self_accept', cell: (m) => <>{pct(m.self_accept.rate)}<div className="sub">{m.self_accept.ai_accepted}/{m.self_accept.deliveries} lần bàn giao ({m.self_accept.direct_complete} tự hoàn tất · {m.self_accept.ai_acceptor} AI nghiệm thu)</div></> },
];

interface AutonomyProps { project: string; projectName?: string }

/** Autonomy board (RT-0505): six metrics per ISO week, for the chosen project or the whole hub; the definitions come from the server. */
export function Autonomy({ project, projectName }: AutonomyProps) {
  const report = useQuery({ queryKey: ['autonomy', project], queryFn: () => api.autonomy(project) });
  if (report.isPending) return <Loading lines={6} />;
  if (report.error) return <Failed error={report.error} retry={() => void report.refetch()} />;
  const { weeks, definitions } = report.data;
  const label = project ? (projectName ?? project) : t('aut.wholeHub');
  if (weeks.length === 0) return <Empty title={<Bi k="aut.noData" />} />;
  return (
    <>
      <p className="hint"><Bi k="aut.lead" vars={{ label }} /></p>
      <div className="card table-wrap">
        <table className="table">
          <caption className="sr-only">{both('aut.caption', { label })}</caption>
          <thead>
            <tr>
              <th scope="col"><Bi k="mx.week" /></th>
              {definitions.map((d) => <th scope="col" key={d.id} className="r">{colName(d)}</th>)}
            </tr>
          </thead>
          <tbody>
            {weeks.map((w) => {
              const m = project ? (w.byProject[project] ?? w.all) : w.all;
              return (
                <tr key={w.week}>
                  <th scope="row" className="num">{w.week}<div className="sub">{day(w.start)}</div></th>
                  {COLUMNS.map((c) => <td key={c.id} className="r">{c.cell(m)}</td>)}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <h3 className="perf-sub"><Bi k="perf.how" /></h3>
      <dl className="card">
        {definitions.map((d) => (
          <div className="dr" key={d.id}><div className="m"><dt className="t">{colName(d)}</dt><dd className="sub">{d.how}</dd></div></div>
        ))}
      </dl>
    </>
  );
}
