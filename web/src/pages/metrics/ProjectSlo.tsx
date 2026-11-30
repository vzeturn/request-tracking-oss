import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, type SloRow, type SloSimulation } from '../../api';
import { Empty, Failed, Loading } from '../../components/ui';
import { Bi } from '../../i18n/Bi';
import { both, t, tVi, type Key } from '../../i18n';

const pct = (v: number | null, digits = 2): string => (v === null ? '—' : `${(v * 100).toFixed(digits)}%`);
const ms = (v: number | null): string => (v === null ? '—' : `${Math.round(v)} ms`);
const STATE: Record<SloRow['state'], Key> = { no_data: 'slo.s.no_data', ok: 'slo.s.ok', warn: 'slo.s.warn', exhausted: 'slo.s.exhausted' };
const TONE: Record<SloRow['state'], string> = { no_data: 'rate-none', ok: 'rate-elite', warn: 'rate-medium', exhausted: 'rate-low' };

const yn = (v: boolean, tr: (k: Key) => string): string => tr(v ? 'slo.yes' : 'slo.no');

function Simulated({ sim }: { sim: SloSimulation }) {
  return (
    <p className="hint" role="status">
      <Bi k="slo.simResult" vars={{ project: sim.project, pct: Math.round(sim.after.consumed.max * 100), blocked: yn(sim.blocked, t), held: sim.held_requests }}
        viVars={{ project: sim.project, pct: Math.round(sim.after.consumed.max * 100), blocked: yn(sim.blocked, tVi), held: sim.held_requests }} />
    </p>
  );
}

/** Per-project SLO and weekly error budget (RT-1167): targets, 7-day measures, budget spent this week, and the feature hold. */
export function ProjectSlo() {
  const client = useQueryClient();
  const report = useQuery({ queryKey: ['slo'], queryFn: () => api.slo(), refetchInterval: 60_000 });
  const simulate = useMutation({ mutationFn: (project: string) => api.simulateSlo(project), onSuccess: () => void client.invalidateQueries({ queryKey: ['slo'] }) });
  if (report.isPending) return <Loading lines={6} />;
  if (report.error) return <Failed error={report.error} retry={() => void report.refetch()} />;
  const { rows, last_simulation: last } = report.data;
  if (rows.length === 0) return <Empty title={<Bi k="aut.noData" />} />;
  return (
    <>
      <p className="hint"><Bi k="slo.lead" /></p>
      {simulate.data && <Simulated sim={simulate.data} />}
      {simulate.error && <Failed error={simulate.error} retry={() => simulate.reset()} />}
      {!simulate.data && last && <p className="hint"><Bi k="slo.lastSim" vars={{ project: last.project, at: last.at.slice(0, 16).replace('T', ' '), blocked: yn(last.blocked, t), held: last.held_requests }}
        viVars={{ project: last.project, at: last.at.slice(0, 16).replace('T', ' '), blocked: yn(last.blocked, tVi), held: last.held_requests }} /></p>}
      <div className="card table-wrap">
        <table className="table">
          <caption className="sr-only">{both('slo.caption')}</caption>
          <thead>
            <tr>
              <th scope="col"><Bi k="slo.project" /></th>
              <th scope="col" className="r"><Bi k="slo.avail" /></th>
              <th scope="col" className="r"><Bi k="slo.p95" /></th>
              <th scope="col" className="r"><Bi k="slo.err" /></th>
              <th scope="col" className="r"><Bi k="slo.budget" /></th>
              <th scope="col"><Bi k="slo.state" /></th>
              <th scope="col" />
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.project_id}>
                <th scope="row">{r.name}<div className="sub">{t('slo.probes', { n: r.d7.probes })}</div></th>
                <td className="r num">{pct(r.d7.availability)}<div className="sub">{t('slo.target')} {pct(r.targets.availability, 1)}</div></td>
                <td className="r num">{ms(r.d7.p95_ms)}<div className="sub">{t('slo.target')} {r.targets.p95_ms} ms</div></td>
                <td className="r num">{pct(r.d7.error_rate)}<div className="sub">{t('slo.target')} {pct(r.targets.error_rate, 1)}{r.d7.error_source ? ` · ${r.d7.error_source}` : ''}</div></td>
                <td className="r num">{Math.round(r.consumed.max * 100)}%</td>
                <td>
                  <span className={`rate ${TONE[r.state]}`}><Bi k={STATE[r.state]} /></span>
                  {r.blocked && !r.simulated && !r.reliability_request && <div className="sub">{r.block_since.slice(0, 10)}</div>}
                  {r.reliability_request && <div className="sub"><Bi k="slo.reliability" />: {r.reliability_request}</div>}
                </td>
                <td className="r">
                  <button type="button" className="btn ghost sm" disabled={simulate.isPending} onClick={() => simulate.mutate(r.project_id)}>
                    {simulate.isPending && simulate.variables === r.project_id ? <Bi k="slo.simulating" /> : <Bi k="slo.simulate" />}
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  );
}
