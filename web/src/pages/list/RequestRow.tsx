import type { CSSProperties } from 'react';
import { Link } from 'react-router-dom';
import { resumeText, type RequestSummary } from '@shared';
import { PriorityIcon, ProjectTag, StatusPill, TaskRing, TypeIcon, ago } from '../../components/ui';
import { Bi } from '../../i18n/Bi';

/** One row of the request list; the title column takes the room the other columns leave. */
export function RequestRow({ r, hue, showOrg }: { r: RequestSummary; hue: number; showOrg: boolean }) {
  return (
    <Link className="rq" to={`/r/${r.id}`} style={{ '--hue': hue } as CSSProperties}>
      <span className="code num">{r.code}</span>
      <span className="cell">
        <div className="title">{r.title}</div>
        <div className="sub meta-line">
          <TypeIcon type={r.type} />
          {(r.priority === 'high' || r.priority === 'urgent') && <span className="show-m"><PriorityIcon priority={r.priority} /></span>}
          <ProjectTag name={r.project_name} hue={hue} orgName={r.org_name} short />
          {r.tenant_name && <span className="rq-tenant"> · {r.tenant_name}</span>}
          {showOrg && <span className="hide-m"> · {r.org_name}</span>}
          <span className="show-m"> · {ago(r.updated_at)}</span>
        </div>
        {r.status === 'in_progress' && r.claim_account && Date.parse(r.claim_until) > Date.now() && <div className="sub"><Bi k="row.claimedBy" /> <b>{r.claim_account}</b></div>}
        {r.status === 'accepted' && r.audit === 'pending' && <div className="sub wait-note"><b><Bi k="row.audit" /></b> · <Bi k="row.auditText" /></div>}
        {r.status === 'in_progress' && r.waiting_on && <div className="sub wait-note">{r.waiting_until && <b className="num">{Date.parse(r.waiting_until) <= Date.now() ? <Bi k="row.aiTurn" ai /> : <Bi k="row.resume" vars={{ when: resumeText(r.waiting_until) }} />} · </b>}{r.waiting_note}</div>}
      </span>
      <span className="hide-m"><PriorityIcon priority={r.priority} /></span>
      <span className="rq-status"><StatusPill status={r.status} waitingOn={r.waiting_on} /></span>
      <span className="hide-m"><TaskRing done={r.tasks_done} total={r.tasks_total} /></span>
      <span className="hide-m small muted">{ago(r.updated_at)}</span>
    </Link>
  );
}
