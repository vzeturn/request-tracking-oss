import type { Priority, RequestType } from '@shared';
import { Bi } from '../i18n/Bi';
import { both } from '../i18n';

/** Shown in the conversation once the assistant has enough: create right here, keep talking, or continue in the chat. */
export function ConfirmCard({ draft, project, creating, onCreate, onMore, onChat }: {
  draft: Record<string, string | null>; project: string | undefined; creating: boolean;
  onCreate: () => void; onMore: () => void; onChat: () => void;
}) {
  return (
    <section className="voice-confirm" aria-label={both('vc.region')}>
      <h3><Bi k="vc.ready" /></h3>
      <dl>
        <div><dt><Bi k="wiz.project" /></dt><dd>{project ?? <em><Bi k="chat.unknown" /></em>}</dd></div>
        <div><dt><Bi k="chat.type" /></dt><dd>{draft.type ? <Bi k={`type.${draft.type as RequestType}`} /> : <em><Bi k="chat.unknown" /></em>}</dd></div>
        <div><dt><Bi k="wiz.priority" /></dt><dd><Bi k={`prio.${(draft.priority as Priority) || 'normal'}`} /></dd></div>
        <div className="wide"><dt><Bi k="wiz.title" /></dt><dd>{draft.title}</dd></div>
        <div className="wide"><dt><Bi k="vc.summary" /></dt><dd className="clamp">{draft.description}</dd></div>
      </dl>
      <div className="voice-actions">
        <button type="button" className="btn primary" onClick={onCreate} disabled={creating}><Bi k={creating ? 'chat.creating' : 'vc.create'} /></button>
        <button type="button" className="btn ghost" onClick={onMore} disabled={creating}><Bi k="vc.more" /></button>
        <button type="button" className="btn ghost" onClick={onChat} disabled={creating}><Bi k="vc.chat" /></button>
      </div>
    </section>
  );
}
