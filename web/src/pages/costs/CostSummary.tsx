import { dong, RATE_DEFAULTS } from '@shared';
import type { CostModel, Statement } from '../../api';
import { Icon } from '../../components/Icon';
import { Bi } from '../../i18n/Bi';
import { fill, type Vars } from '../../i18n/entry';
import { LEGEND, type LegendKey } from './legend';
import { both, type Key } from '../../i18n';
import { Reason } from './ProjectStatement';
import { groups, reconcile } from './statement';
import './statement.css';

const GROUP_KEY: Record<'projects' | 'cloud' | 'services', Key> = { projects: 'cost.groupProjects', cloud: 'cost.cloud', services: 'cost.services' };
const minus = (n: number): string => (n > 0 ? `−${dong(n)}` : '—');

/** Top of the statement: value − waived = to pay, then the split by group with each project under "Projects". */
export function CostSummary({ model }: { model: CostModel }) {
  return (
    <>
      <div className="cs-eq" role="group" aria-label={both('cost.equation')}>
        <div className="kpi"><i><Bi k="cost.kpiGross" /></i><b className="num">{dong(model.gross_vnd)}</b></div>
        <span className="cs-op" aria-hidden>−</span>
        <div className="kpi"><i><Bi k="cost.kpiWaived" /></i><b className="num muted">{dong(model.waived_vnd)}</b></div>
        <span className="cs-op" aria-hidden>=</span>
        <div className="kpi pay"><i><Bi k="cost.kpiPay" /></i><b className="num">{dong(model.total_vnd)}</b></div>
      </div>
      <div className="st-wrap cs-wrap">
        <table className="table cost-st cs-table">
          <thead>
            <tr><th scope="col"><Bi k="cost.item" /></th><th scope="col" className="r"><Bi k="cost.gross" /></th><th scope="col" className="r"><Bi k="cost.subWaived" /></th><th scope="col" className="r"><Bi k="cost.kpiPay" /></th></tr>
          </thead>
          <tbody>
            {groups(model).map((g) => (
              g.key === 'projects' ? [
                <tr key="projects" className="st-group-row">
                  <th scope="row" data-label={both('cost.item')}><Bi k={GROUP_KEY[g.key]} /> ({model.projects.length})</th>
                  <td className="r num" data-label={both('cost.gross')}>{dong(g.value)}</td>
                  <td className="r num muted" data-label={both('cost.subWaived')}>{minus(g.waived)}</td>
                  <td className="r num pay" data-label={both('cost.kpiPay')}>{dong(g.pay)}</td>
                </tr>,
                ...model.projects.map((p) => (
                  <tr key={`p:${p.name}`} className={`cs-sub${p.charged_vnd === 0 ? ' zero' : ''}`}>
                    <th scope="row" data-label={both('cost.item')}>{p.name}{p.waive_reason && <span className="chip"><Icon name="seal" size={12} /><Reason reason={p.waive_reason} /></span>}</th>
                    <td className="r num" data-label={both('cost.gross')}>{dong(p.charged_vnd + p.waived_vnd)}</td>
                    <td className="r num muted" data-label={both('cost.subWaived')}>{minus(p.waived_vnd)}</td>
                    <td className="r num" data-label={both('cost.kpiPay')}>{dong(p.charged_vnd)}</td>
                  </tr>
                )),
              ] : (
                <tr key={g.key} className="st-group-row">
                  <th scope="row" data-label={both('cost.item')}><Bi k={GROUP_KEY[g.key]} /></th>
                  <td className="r num" data-label={both('cost.gross')}>{dong(g.value)}</td>
                  <td className="r num muted" data-label={both('cost.subWaived')}>{minus(g.waived)}</td>
                  <td className="r num pay" data-label={both('cost.kpiPay')}>{dong(g.pay)}</td>
                </tr>
              )
            ))}
          </tbody>
          <tfoot>
            <tr className="st-pay">
              <th scope="row"><Bi k="cost.total" /></th>
              <td className="r num">{dong(model.gross_vnd)}</td><td className="r num muted">{minus(model.waived_vnd)}</td><td className="r num">{dong(model.total_vnd)}</td>
            </tr>
          </tfoot>
        </table>
      </div>
    </>
  );
}

/** Σ projects + cloud + services = total, shown as a sum; a visible warning when it, or any project, does not add up. */
export function Reconcile({ model }: { model: CostModel }) {
  const r = reconcile(model);
  return (
    <section className={`card cs-recon${r.ok ? '' : ' off'}`} aria-live="polite">
      <div className="card-head">
        <h2 className="grow"><Bi k="cost.recon" /></h2>
        {r.ok
          ? <span className="pill done"><Icon name="checkCircle" size={14} /><Bi k="cost.reconOk" /></span>
          : <span className="pill warn" role="alert"><Icon name="info" size={14} /><Bi k="cost.reconOff" vars={{ diff: dong(Math.abs(r.sum - r.total)) }} /></span>}
      </div>
      <p className="cs-sum num">
        <span><Bi k="cost.reconProjects" /> {dong(r.projects)}</span><span aria-hidden> + </span>
        <span><Bi k="cost.cloud" /> {dong(r.cloud)}</span><span aria-hidden> + </span>
        <span><Bi k="cost.services" /> {dong(r.services)}</span><span aria-hidden> = </span>
        <b>{dong(r.sum)}</b>
        <span className="muted"> · <Bi k="cost.reconTotal" /> {dong(r.total)}</span>
      </p>
      {!r.ok && (
        <div className="cs-warn">
          <p><Bi k="cost.reconWarn" /></p>
          {r.mismatches.length > 0 && <ul>{r.mismatches.map((m) => <li key={m.name}><Bi k="cost.reconProject" vars={{ name: m.name, rows: dong(m.rows), total: dong(m.total) }} /></li>)}</ul>}
        </div>
      )}
    </section>
  );
}

const monthText = (ym: string): string => `${Number(ym.slice(5))}/${ym.slice(0, 4)}`;

/** "How it is calculated", in plain words and the month's own rates; collapsed by default. */
export function CostLegend({ statement }: { statement: Statement | null }) {
  const a = statement?.assumptions ?? {};
  const rate = a.owner_hourly_vnd ?? RATE_DEFAULTS.promo;
  const standard = a.owner_hourly_standard_vnd ?? RATE_DEFAULTS.standard;
  const until = monthText(a.owner_hourly_promo_until ?? RATE_DEFAULTS.promoUntil);
  const design = a.design_hourly_vnd ?? RATE_DEFAULTS.design;
  const keys: LegendKey[] = ['design', 'urgent', 'ai', 'packages', 'free', 'infra', 'services'];
  return (
    <details className="card cs-legend">
      <summary className="card-head"><Icon name="info" size={16} /><h2 className="grow"><Bi k="cost.howTitle" /></h2></summary>
      <ul className="card-body">
        <li><LegendLine k="labor" vars={{ rate: dong(rate), standard: dong(standard), until }} /></li>
        {keys.map((k) => <li key={k}><LegendLine k={k} vars={{ design: dong(design) }} /></li>)}
      </ul>
    </details>
  );
}

/** One legend line in both languages, with the same markup as <Bi> (English shown, Vietnamese on hover/focus). */
function LegendLine({ k, vars }: { k: LegendKey; vars: Vars }) {
  const { en, vi } = LEGEND[k];
  return (
    <span className="bi">
      <span className="bi-en" lang="en">{fill(en, vars)}</span>
      <span className="bi-vi" lang="vi">{fill(vi, vars)}</span>
    </span>
  );
}
