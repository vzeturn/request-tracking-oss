import { type FIELD_LABELS, type Priority, type RequestType } from '@shared';
import { Bi } from '../../i18n/Bi';
import { both } from '../../i18n';

const EXTRA: Array<keyof typeof FIELD_LABELS> = [
  'business_reason', 'current_behavior', 'expected_behavior', 'steps_to_reproduce', 'acceptance_criteria', 'location', 'environment', 'affected_scope',
];

/** The draft the assistant understood, shown in full before anything is created (RT-0369). */
export function DraftCard({ draft, project, files, creating, onConfirm, onMore }: {
  draft: Record<string, string | null>; project: string | undefined; files: number; creating: boolean; onConfirm: () => void; onMore: () => void;
}) {
  return (
    <section className="voice-confirm" aria-label={both('chat.draft')}>
      <h3><Bi k="chat.draft" /></h3>
      <dl>
        <div><dt><Bi k="wiz.project" /></dt><dd>{project ?? <em><Bi k="chat.unknown" /></em>}</dd></div>
        <div><dt><Bi k="chat.type" /></dt><dd>{draft.type ? <Bi k={`type.${draft.type as RequestType}`} /> : <em><Bi k="chat.unknown" /></em>}</dd></div>
        <div><dt><Bi k="wiz.priority" /></dt><dd><Bi k={`prio.${(draft.priority as Priority) || 'normal'}`} /></dd></div>
        <div className="wide"><dt><Bi k="wiz.title" /></dt><dd>{draft.title}</dd></div>
        <div className="wide"><dt><Bi k="wiz.desc" /></dt><dd className="clamp">{draft.description}</dd></div>
        {files > 0 && <div className="wide"><dt><Bi k="chat.files" /></dt><dd><Bi k="chat.filesNow" vars={{ n: files }} /></dd></div>}
        {EXTRA.filter((k) => draft[k]).map((k) => <div key={k} className="wide"><dt><Bi k={`field.${k}`} /></dt><dd className="clamp">{draft[k]}</dd></div>)}
      </dl>
      <p className="muted small"><Bi k="chat.sentAsYou" /></p>
      <div className="voice-actions">
        <button type="button" className="btn primary" onClick={onConfirm} disabled={creating}><Bi k={creating ? 'chat.creating' : 'chat.confirm'} /></button>
        <button type="button" className="btn ghost" onClick={onMore} disabled={creating}><Bi k="chat.editMore" /></button>
      </div>
    </section>
  );
}
