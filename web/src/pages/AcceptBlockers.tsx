import { useQuery } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { api, type AcceptanceBlockerKind, type AcceptanceBlockerReport } from '../api';
import { Failed, Loading, ago, day } from '../components/ui';
import { Bi } from '../i18n/Bi';
import type { Key } from '../i18n';

/** RT-1473 (ADR 0156): delivered requests with the exact reason each one still waits for acceptance. Read only, owner page. */

const KIND: Record<AcceptanceBlockerKind, Key> = {
  owner_hold: 'ablk.k.owner_hold', waiting_owner: 'ablk.k.waiting_owner', ai_check_missing: 'ablk.k.ai_check_missing',
  ai_check_no_verdict: 'ablk.k.ai_check_no_verdict', gate_line: 'ablk.k.gate_line', partner_check: 'ablk.k.partner_check',
  stored_check_failing: 'ablk.k.stored_check_failing', partner_replied: 'ablk.k.partner_replied',
};
const WAIVABLE_KINDS = new Set<AcceptanceBlockerKind>(['gate_line', 'partner_check']);
const numberOf = (code: string): number => Number(code.replace(/^RT-/i, ''));

function Row({ report }: { report: AcceptanceBlockerReport }) {
  return (
    <div className="dr">
      <div className="m">
        <div className="t"><Link to={`/r/${numberOf(report.request_id)}`}><span className="num">{report.request_id}</span></Link> {report.title}</div>
        <div className="sub">{report.project} · <span className="num" title={day(report.delivered_at)}>{ago(report.delivered_at)}</span></div>
        {report.ready ? <p className="hint"><Bi k="ablk.readyNote" /></p> : (
          <ul className="stack">
            {report.blockers.map((b, i) => (
              <li key={`${b.kind}-${b.line ?? i}`}>
                <span className="pill"><Bi k={KIND[b.kind]} /></span>{' '}
                {WAIVABLE_KINDS.has(b.kind) && <span className={`pill ${b.waivable ? 'doing' : ''}`}><Bi k={b.waivable ? 'ablk.waivable' : 'ablk.notWaivable'} /></span>}
                <div className="sub">{b.detail}</div>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}

export function AcceptBlockers() {
  const reports = useQuery({ queryKey: ['acceptance-blockers'], queryFn: api.acceptanceBlockers });
  const list = reports.data ?? [];
  const ready = list.filter((r) => r.ready);
  const waiting = list.filter((r) => !r.ready);
  const section = (title: Key, rows: AcceptanceBlockerReport[]) => (
    <section className="card">
      <div className="card-head"><div><h2><Bi k={title} /> <span className="count-chip num">{rows.length}</span></h2></div></div>
      {rows.length === 0 ? <div className="card-body"><p className="hint"><Bi k="ablk.none" /></p></div>
        : <div className="rows">{rows.map((r) => <Row key={r.request_id} report={r} />)}</div>}
    </section>
  );
  return (
    <div className="page">
      <header className="page-head list-head">
        <h1><Bi k="nav.acceptance" /></h1>
        <p><Bi k="ablk.lead" /></p>
      </header>
      {reports.isPending ? <section className="card"><div className="card-body"><Loading lines={4} /></div></section>
        : reports.error ? <section className="card"><div className="card-body"><Failed error={reports.error} retry={() => void reports.refetch()} /></div></section>
          : <>{section('ablk.waiting', waiting)}{section('ablk.ready', ready)}</>}
    </div>
  );
}
