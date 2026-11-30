import { Link } from 'react-router-dom';
import {
  requestCode,
  type RequestDetail, type TriageRecommendation,
} from '@shared';
import { dayTime } from '../../components/ui';
import { AiMark } from '../../components/AiMark';
import { Bi } from '../../i18n/Bi';
import { both } from '../../i18n';

const TONE: Record<TriageRecommendation, string> = { approve: 'accepted', ask: 'needs_info', reject: 'rejected', discuss: 'delivered' };

type Props = { request: RequestDetail };

/** What the AI pre-review made of the request. Shown to the team only; the decision stays with the owner. */
export function TriageCard({ request }: Props) {
  const t = request.triage;
  if (!t) return null;
  const priorityDiffers = t.suggested_priority !== request.priority;
  const typeDiffers = t.suggested_type !== request.type;
  return (
    <details className="card triage fold-card" aria-label={both('tr.label')} open={t.compliance !== 'ok' || undefined}>
      <summary className="card-head">
        <h2><AiMark /> <Bi k="tr.title" /> <span className="muted small">· {dayTime(t.created_at)} · <Bi k="tr.teamOnly" /></span></h2>
        <span className={`pill ${TONE[t.recommendation]}`}><Bi k={`triageRec.${t.recommendation}`} /></span>
      </summary>
      <div className="card-body dl">
        {t.compliance !== 'ok' && (
          <div className={`banner ${t.compliance === 'violation' ? 'danger' : 'warn'}`} role="alert">
            <h3><Bi k="tr.compliance" /> <Bi k={`triageCompliance.${t.compliance}`} /></h3>
            <p className="pre">{t.compliance_note}</p>
          </div>
        )}
        <p className="triage-lead">{t.reason}</p>
        <div className="triage-facts">
          <div><span><Bi k="tr.info" /></span><b><Bi k={`triageReady.${t.completeness}`} /></b></div>
          <div><span><Bi k="tr.tier" /></span><b><Bi k={`triageTier.${t.tier}`} /></b></div>
          <div><span><Bi k="tr.estimate" /></span><b className="num">{t.estimate_hours} giờ</b></div>
          <div><span><Bi k="tr.aiPrio" /></span><b><Bi k={`prio.${t.suggested_priority}`} />{priorityDiffers && <em> (<Bi k="tr.now" /> <Bi k={`prio.${request.priority}`} />)</em>}</b></div>
          {typeDiffers && <div><span><Bi k="tr.aiType" /></span><b><Bi k={`type.${t.suggested_type}`} /></b></div>}
        </div>
        <div><h3><Bi k="tr.summary" /></h3><p className="pre">{t.summary}</p></div>
        {t.questions.length > 0 && (
          <div>
            <h3>{t.asked ? <Bi k="tr.asked" /> : <Bi k="tr.shouldAsk" />}</h3>
            <ul className="criteria">{t.questions.map((q) => <li key={q}>{q}</li>)}</ul>
            {t.quick_answers.length > 0 && <p className="small muted mt-1"><Bi k="tr.quick" /> {t.quick_answers.join(' · ')}</p>}
          </div>
        )}
        {(t.proposed_title || t.proposed_description || t.proposed_criteria.length > 0) && (
          <div className="triage-proposal">
            <h3><Bi k="tr.normalized" /></h3>
            {t.proposed_title && <p className="triage-proposal-title">{t.proposed_title}</p>}
            {t.proposed_description && <p className="pre">{t.proposed_description}</p>}
            {t.proposed_criteria.length > 0 && (
              <>
                <h3 className="mt-2"><Bi k="tr.criteria" /></h3>
                <ul className="criteria">{t.proposed_criteria.map((c) => <li key={c}>{c}</li>)}</ul>
              </>
            )}
          </div>
        )}
        {t.risks && <div><h3><Bi k="tr.risks" /></h3><p className="pre">{t.risks}</p></div>}
        {t.duplicate_of !== null && (
          <div>
            <h3><Bi k="tr.dupOf" /></h3>
            <p className="triage-related"><Link className="chip num" to={`/r/${t.duplicate_of}`}>{requestCode(t.duplicate_of)}</Link>{t.covers_more && <span className="muted small"> <Bi k="tr.coversMore" /></span>}</p>
          </div>
        )}
        {t.related.length > 0 && (
          <div>
            <h3><Bi k="tr.related" /></h3>
            <p className="triage-related">{t.related.map((id) => <Link key={id} className="chip num" to={`/r/${id}`}>{requestCode(id)}</Link>)}</p>
          </div>
        )}
      </div>
    </details>
  );
}
