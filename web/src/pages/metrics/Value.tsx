import { useQuery } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { api } from '../../api';
import { Empty, Failed, Loading } from '../../components/ui';
import { Bi } from '../../i18n/Bi';
import type { Key } from '../../i18n';

const num = (v: number): string => v.toLocaleString('vi-VN', { maximumFractionDigits: 2 });
const vnd = (v: number): string => `${v.toLocaleString('vi-VN')} ₫`;
const day = (iso: string): string => (iso ? new Date(iso).toLocaleDateString('vi-VN') : '—');
const VIA: Record<string, Key> = { discord: 'val.viaDiscord', email: 'val.viaEmail', stored: 'val.viaStored' };

/**
 * Value tab (RT-0524): the weekly reports the hub wrote itself (numbers rendered by the hub, narrative by AI or the
 * template) and the latest closed requests with their value estimate and its calculation written out.
 */
export function Value() {
  const reports = useQuery({ queryKey: ['weekly-reports'], queryFn: () => api.weeklyReports() });
  const values = useQuery({ queryKey: ['request-values'], queryFn: () => api.requestValues() });
  return (
    <>
      <p className="hint">
        <Bi k="val.lead" />
      </p>
      <h3 className="perf-sub"><Bi k="val.weekly" /></h3>
      {reports.isPending ? <Loading lines={4} /> : reports.error ? <Failed error={reports.error} retry={() => void reports.refetch()} /> : (
        <div className="card">
          {reports.data.length === 0 ? <Empty title={<Bi k="val.noWeekly" />} /> : reports.data.map((r) => (
            <details className="dr metric-method" key={r.id}>
              <summary>
                <b>{r.week}</b> · {r.audience === 'owner' ? <Bi k="val.allProjects" /> : <Bi k="val.org" vars={{ org: r.org }} />} · {r.sent_at ? (VIA[r.sent_via] ? <Bi k={VIA[r.sent_via]!} /> : r.sent_via) : <Bi k="val.notSent" />}
                {' · '}<Bi k={r.prose_source === 'template' ? 'val.byTemplate' : 'val.byAi'} />
              </summary>
              <p>{r.narrative}</p>
              <table className="table">
                <tbody>{r.rows.map(([label, value]) => <tr key={label}><td>{label}</td><td className="num"><b>{value}</b></td></tr>)}</tbody>
              </table>
            </details>
          ))}
        </div>
      )}
      <h3 className="perf-sub"><Bi k="val.perRequest" /></h3>
      {values.isPending ? <Loading lines={6} /> : values.error ? <Failed error={values.error} retry={() => void values.refetch()} /> : (
        <div className="card">
          {values.data.length === 0 ? <Empty title={<Bi k="val.noClosed" />} /> : values.data.map((v) => (
            <div className="dr" key={v.id}>
              <div className="m">
                <div className="t"><Link to={`/r/${v.id}`}>{v.code}</Link> · {v.title}</div>
                <div className="sub"><Bi k="val.closed" vars={{ day: day(v.closed_at), v: v.model_version }} /></div>
                <details className="metric-method"><summary><Bi k="perf.how" /></summary><p className="sub">{v.method}</p></details>
              </div>
              <div className="amt num"><Bi k="val.hours" vars={{ n: num(v.hours_saved) }} />
                <div className="sub"><Bi k="val.incidents" vars={{ n: num(v.incidents_avoided) }} /> · {vnd(v.revenue_protected_vnd)}</div>
              </div>
            </div>
          ))}
        </div>
      )}
    </>
  );
}
