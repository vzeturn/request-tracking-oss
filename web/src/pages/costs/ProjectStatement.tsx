import { useState } from 'react';
import { Link } from 'react-router-dom';
import { dong, type WaiveReason } from '@shared';
import type { ProjectCost, RequestCost, StatementLine } from '../../api';
import { Icon } from '../../components/Icon';
import { Bi } from '../../i18n/Bi';
import { both, type Key } from '../../i18n';
import { aiInAmount, isInfraLine, lineBasis, lineQty, lineStatus, projectRows, requestQty, requestStatus, type RowStatus } from './statement';
import './statement.css';

const REQUESTS_SHOWN = 10;
const STATUS_KEY: Record<Exclude<RowStatus, 'none'>, Key> = { charged: 'cost.st.charged', free: 'cost.st.free', partial: 'cost.st.partial' };

export function StatusBadge({ status }: { status: RowStatus }) {
  if (status === 'none') return <span className="muted">—</span>;
  return <span className={`pill st-badge ${status}`}><Icon name={status === 'charged' ? 'coins' : 'seal'} size={14} /><Bi k={STATUS_KEY[status]} /></span>;
}

export const Reason = ({ reason }: { reason: WaiveReason }) => <Bi k={`cost.reason.${reason}`} />;

/** A money cell: waived amounts are struck through so the eye reads them as not paid. */
const Money = ({ value, struck }: { value: number; struck?: boolean }) =>
  (struck ? <s className="muted">{dong(value)}</s> : <>{dong(value)}</>);

function LineRow({ line, partner, usdVnd }: { line: StatementLine; partner: boolean; usdVnd?: number }) {
  const status = lineStatus(line);
  return (
    <tr className={status === 'free' ? 'is-free' : undefined}>
      <th scope="row" data-label={both('cost.colItem')}>{line.item}</th>
      <td data-label={both('cost.colDetail')}>{lineBasis(line, partner) || <span className="muted">—</span>}</td>
      <td className="num" data-label={both('cost.colQty')}>{lineQty(line, usdVnd) || <span className="muted">—</span>}</td>
      <td className="r num" data-label={both('cost.colAmount')}><Money value={line.amount_vnd} struck={status === 'free'} /></td>
      <td data-label={both('cost.colStatus')}><StatusBadge status={status} /></td>
      <td data-label={both('cost.colReason')}>
        {line.waive_reason ? <Reason reason={line.waive_reason} /> : isInfraLine(line) ? <span className="muted"><Bi k="cost.infraAlways" /></span> : <span className="muted">—</span>}
      </td>
    </tr>
  );
}

function RequestRow({ project, request }: { project: ProjectCost; request: RequestCost }) {
  const status = requestStatus(request);
  const inAmount = aiInAmount(project, request);
  const shownAi = request.ai_vnd - inAmount;
  const qty = requestQty(request);
  return (
    <tr className={`st-req${status === 'free' ? ' is-free' : ''}`}>
      <th scope="row" data-label={both('cost.colItem')}>
        <Link to={`/r/${request.request_id}`}><b className="code num">{request.code}</b> {request.title}</Link>
        {request.urgent && request.units.some((u) => u.factor > 1) && <span className="chip prio urgent"><Icon name="flame" size={12} />×{request.units.find((u) => u.factor > 1)!.factor} khẩn cấp</span>}
      </th>
      <td data-label={both('cost.colDetail')}>
        {inAmount > 0 && <div>AI {dong(inAmount)} · <Bi k="cost.aiInAmount" /></div>}
        {shownAi > 0 && <div className="muted">AI {dong(shownAi)} · <Bi k="cost.aiIncluded" /></div>}
        {request.other_vnd > 0 && <div>Khác {dong(request.other_vnd)}</div>}
        {inAmount <= 0 && shownAi <= 0 && request.other_vnd <= 0 && <span className="muted">—</span>}
      </td>
      <td className="num" data-label={both('cost.colQty')}>{qty.length > 0 ? qty.map((q) => <div key={q}>{q}</div>) : <span className="muted">—</span>}</td>
      <td className="r num" data-label={both('cost.colAmount')}>
        {request.value_vnd > 0 ? <Money value={request.value_vnd} struck={status === 'free'} /> : <span className="muted">—</span>}
        {status === 'partial' && <div className="st-sub"><Bi k="cost.kpiPay" /> {dong(request.charged_vnd)}</div>}
      </td>
      <td data-label={both('cost.colStatus')}><StatusBadge status={status} /></td>
      <td data-label={both('cost.colReason')}>{request.waive_reason ? <Reason reason={request.waive_reason} /> : <span className="muted">—</span>}</td>
    </tr>
  );
}

/** One project as an accountant's statement: every line and request with quantity × unit price, status and the rule that waives it. */
export function ProjectStatement({ project, partner, usdVnd }: { project: ProjectCost; partner: boolean; usdVnd?: number }) {
  const [all, setAll] = useState(false);
  const gross = project.charged_vnd + project.waived_vnd;
  const rows = projectRows(project);
  const off = rows.charged !== project.charged_vnd || rows.value !== gross;
  const shown = all ? project.requests : project.requests.slice(0, REQUESTS_SHOWN);
  return (
    <details className="card cost-card cp">
      <summary className="cp-head">
        <div className="cp-name">
          <h3>{project.name}</h3>
          {project.waive_reason && <span className="chip"><Icon name="seal" size={14} /><Reason reason={project.waive_reason} /></span>}
          {off && <span className="pill warn"><Bi k="cost.reconOff" vars={{ diff: dong(Math.abs(rows.charged - project.charged_vnd) || Math.abs(rows.value - gross)) }} /></span>}
        </div>
        <div className="cp-nums">
          <span className="cp-n"><i><Bi k="cost.gross" /></i><b className="num">{dong(gross)}</b></span>
          <span className="cp-n"><i><Bi k="cost.subWaived" /></i><b className="num muted">{project.waived_vnd > 0 ? `−${dong(project.waived_vnd)}` : '—'}</b></span>
          <span className="cp-n pay"><i><Bi k="cost.kpiPay" /></i><b className="num">{dong(project.charged_vnd)}</b></span>
        </div>
      </summary>
      {project.note && <p className="hint cp-note">{project.note}</p>}
      <div className="st-wrap">
        <table className="table cost-st">
          <thead>
            <tr>
              <th scope="col"><Bi k="cost.colItem" /></th><th scope="col"><Bi k="cost.colDetail" /></th><th scope="col"><Bi k="cost.colQty" /></th>
              <th scope="col" className="r"><Bi k="cost.colAmount" /></th><th scope="col"><Bi k="cost.colStatus" /></th><th scope="col"><Bi k="cost.colReason" /></th>
            </tr>
          </thead>
          <tbody>
            {project.lines.map((line, i) => <LineRow key={i} line={line} partner={partner} usdVnd={usdVnd} />)}
            {project.requests.length > 0 && <tr className="st-group"><th colSpan={6} scope="rowgroup"><Bi k="cost.requestsHead" /> ({project.requests.length})</th></tr>}
            {shown.map((request) => <RequestRow key={request.request_id} project={project} request={request} />)}
          </tbody>
          <tfoot>
            <tr><th scope="row" colSpan={3}><Bi k="cost.gross" /></th><td className="r num">{dong(gross)}</td><td colSpan={2} /></tr>
            <tr><th scope="row" colSpan={3}><Bi k="cost.subWaived" /></th><td className="r num muted">{project.waived_vnd > 0 ? `−${dong(project.waived_vnd)}` : dong(0)}</td><td colSpan={2} /></tr>
            <tr className="st-pay"><th scope="row" colSpan={3}><Bi k="cost.kpiPay" /></th><td className="r num">{dong(project.charged_vnd)}</td><td colSpan={2} /></tr>
          </tfoot>
        </table>
        {project.requests.length > REQUESTS_SHOWN && (
          <button type="button" className="cp-more" onClick={() => setAll(!all)}>
            <Bi k={all ? 'cost.less' : 'cost.more'} vars={{ n: project.requests.length - REQUESTS_SHOWN }} />
          </button>
        )}
      </div>
    </details>
  );
}
