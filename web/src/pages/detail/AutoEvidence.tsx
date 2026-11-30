import { isEvidenceLink, type AutoEvidenceDto, type RequestDetail } from '@shared';
import { dayTime } from '../../components/ui';
import { Bi } from '../../i18n/Bi';
import { evidenceCount } from './acceptForm';

/** The evidence the hub gathered for the delivery (RT-1440): one row per item, its state and what was found. */
export function AutoEvidenceList({ evidence }: { evidence: AutoEvidenceDto }) {
  return (
    <ul className="auto-evidence-list">
      {evidence.items.map((item) => (
        <li key={item.key} className={`auto-evidence-item ae-${item.state}`}>
          <span className="auto-evidence-key"><Bi k={`ae.key.${item.key}`} /></span>
          <span className={`pill ae-pill ae-${item.state}`}><Bi k={`ae.state.${item.state}`} /></span>
          <span className="auto-evidence-detail">
            {item.link && isEvidenceLink(item.link) ? <a href={item.link} target="_blank" rel="noopener noreferrer">{item.detail}</a> : item.detail}
          </span>
        </li>
      ))}
    </ul>
  );
}

/** The count line: "Complete: 6/6 items" or "4/6 items so far". */
export function AutoEvidenceStatus({ evidence }: { evidence: AutoEvidenceDto }) {
  const { done, total } = evidenceCount(evidence);
  return (
    <p className={`auto-evidence-status ${evidence.complete ? 'is-complete' : 'is-open'}`} role="status">
      <Bi k={evidence.complete ? 'ae.complete' : 'ae.incomplete'} vars={{ done, total }} />
    </p>
  );
}

/** Detail page card: shown while the delivery waits for acceptance and after it was accepted. */
export function AutoEvidenceCard({ request }: { request: RequestDetail }) {
  const evidence = request.auto_evidence;
  if (!evidence || (request.status !== 'delivered' && request.status !== 'accepted')) return null;
  return (
    <section className="card auto-evidence-card" aria-labelledby="auto-evidence-title">
      <div className="card-head">
        <h2 id="auto-evidence-title"><Bi k="ae.title" /></h2>
        <span className="muted"><Bi k="ae.collected" vars={{ at: dayTime(evidence.collected_at) }} /></span>
      </div>
      <div className="card-body">
        <AutoEvidenceStatus evidence={evidence} />
        <AutoEvidenceList evidence={evidence} />
        {request.status === 'delivered' && <p className="muted auto-evidence-rule"><Bi k="ae.rule" /></p>}
      </div>
    </section>
  );
}
