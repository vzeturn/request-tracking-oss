import { Link } from 'react-router-dom';
import { type FIELD_LABELS, type Priority, type RequestType, type Status } from '@shared';
import type { ChatDraftView } from '../../api';
import { Bi } from '../../i18n/Bi';
import { both } from '../../i18n';

const EXTRA: Array<keyof typeof FIELD_LABELS> = [
  'business_reason', 'current_behavior', 'expected_behavior', 'steps_to_reproduce', 'acceptance_criteria', 'location', 'environment', 'affected_scope',
];

/**
 * One draft the assistant understood, shown in full before anything is created (RT-0369). A conversation may hold
 * several (RT-1690): each has its own card, its own missing details and its own create button.
 */
export function DraftCard({ view, project, files, creating, onConfirm, onMore }: {
  view: ChatDraftView; project: string | undefined; files: number; creating: boolean; onConfirm: () => void; onMore: () => void;
}) {
  const { draft } = view;
  const gaps = Object.values(view.gaps);
  const unknown = <em><Bi k="chat.unknown" /></em>;
  return (
    <section className="voice-confirm" aria-label={both('chat.draft')}>
      <h3><Bi k="chat.draft" /></h3>
      <dl>
        <div><dt><Bi k="wiz.project" /></dt><dd>{project ?? unknown}</dd></div>
        <div><dt><Bi k="chat.type" /></dt><dd>{draft.type ? <Bi k={`type.${draft.type as RequestType}`} /> : unknown}</dd></div>
        <div><dt><Bi k="wiz.priority" /></dt><dd><Bi k={`prio.${(draft.priority as Priority) || 'normal'}`} /></dd></div>
        <div className="wide"><dt><Bi k="wiz.title" /></dt><dd>{draft.title || unknown}</dd></div>
        <div className="wide"><dt><Bi k="wiz.desc" /></dt><dd className="full">{draft.description || unknown}</dd></div>
        {files > 0 && <div className="wide"><dt><Bi k="chat.files" /></dt><dd><Bi k="chat.filesNow" vars={{ n: files }} /></dd></div>}
        {EXTRA.filter((k) => draft[k]).map((k) => <div key={k} className="wide"><dt><Bi k={`field.${k}`} /></dt><dd className="full">{draft[k]}</dd></div>)}
      </dl>
      {!view.ready && (
        <div className="chat-gaps">
          <p className="small"><Bi k="chat.missing" /></p>
          {gaps.length > 0 && <ul className="small">{gaps.map((gap, i) => <li key={i}>{gap}</li>)}</ul>}
          <p className="muted small"><Bi k="chat.notReady" /></p>
        </div>
      )}
      {!!view.similar?.length && (
        <div className="chat-similar" role="note">
          <p className="small"><Bi k="chat.similar" /></p>
          <ul className="small">
            {view.similar.map((ref) => (
              <li key={ref.id}>
                <Link to={`/r/${ref.id}`} target="_blank" rel="noopener"><span className="chat-code">{ref.code}</span> {ref.title}</Link>
                {' '}<span className="muted">(<Bi k={`status.${ref.status as Status}`} />)</span>
              </li>
            ))}
          </ul>
          <p className="muted small"><Bi k="chat.similarHint" /></p>
        </div>
      )}
      {view.ready && <p className="muted small"><Bi k="chat.sentAsYou" /></p>}
      <div className="voice-actions">
        <button type="button" className="btn primary" onClick={onConfirm} disabled={creating || !view.ready}><Bi k={creating ? 'chat.creating' : 'chat.createThis'} /></button>
        <button type="button" className="btn ghost" onClick={onMore} disabled={creating}><Bi k="chat.editMore" /></button>
      </div>
    </section>
  );
}
