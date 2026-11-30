import type { RequestType } from '@shared';
import { DraftCard } from './DraftCard';
import { RefStatus, RequestReview } from './RequestReview';
import type { PanelItem } from './items';
import { Bi } from '../../i18n/Bi';
import { both } from '../../i18n';

const BODY_ID = 'chat-side-body';

function Row({ item, project, current, onSelect }: { item: PanelItem; project: string | undefined; current: boolean; onSelect: () => void }) {
  const draft = item.view?.draft ?? {};
  const title = item.kind === 'request' ? item.ref.title : draft.title;
  const type = draft.type as RequestType | null | undefined;
  return (
    <li>
      <button type="button" className="chat-item" aria-current={current ? 'true' : undefined} onClick={onSelect}>
        <span className="chat-item-title">{title || <em><Bi k="chat.noTitle" /></em>}</span>
        {(project || type) && (
          <span className="chat-item-meta">{project}{project && type ? ' · ' : ''}{type && <Bi k={`type.${type}`} />}</span>
        )}
        {item.kind === 'request'
          ? <span className="chat-item-state"><span className="chat-state made"><Bi k="chat.stMade" vars={{ code: item.ref.code }} /></span><RefStatus status={item.ref.status} /></span>
          : <span className={`chat-state${item.view.ready ? ' ready' : ''}`}><Bi k={item.view.ready ? 'chat.stReady' : 'chat.stDraft'} /></span>}
      </button>
    </li>
  );
}

/**
 * "Yêu cầu trong cuộc trò chuyện" (RT-1690): every draft and every created request of the conversation, and the review
 * pane of the selected one. Beside the conversation on a desktop; a collapsible section above the input on a phone.
 */
export function RequestsPanel({ items, selected, onSelect, projectName, open, onToggle, ready, busy, files, onCreate, onCreateAll, onMore }: {
  items: PanelItem[]; selected: PanelItem | null; onSelect: (id: string) => void; projectName: (id: string | null | undefined) => string | undefined;
  open: boolean; onToggle: () => void; ready: number; busy: boolean; files: number;
  onCreate: (key: string) => void; onCreateAll: () => void; onMore: () => void;
}) {
  const projectOf = (item: PanelItem) => projectName(item.kind === 'request' ? item.ref.project_id : item.view.draft.project_id);
  return (
    <aside className={`chat-side${items.length ? '' : ' empty'}${open ? ' open' : ''}`} aria-label={both('chat.panel')}>
      <div className="chat-side-head">
        <h2><Bi k="chat.panel" /> {items.length > 0 && <span className="chat-side-count">({items.length})</span>}</h2>
        <button type="button" className="btn sm ghost chat-side-toggle" aria-expanded={open} aria-controls={BODY_ID} onClick={onToggle}>
          <Bi k={open ? 'chat.panelHide' : 'chat.panelShow'} />
        </button>
      </div>
      <div id={BODY_ID} className="chat-side-body">
        {items.length === 0 && <p className="muted small"><Bi k="chat.panelEmpty" /></p>}
        {items.length > 0 && (
          <ul className="chat-items">
            {items.map((item) => <Row key={item.id} item={item} project={projectOf(item)} current={item.id === selected?.id} onSelect={() => onSelect(item.id)} />)}
          </ul>
        )}
        {ready >= 2 && (
          <button type="button" className="btn primary" onClick={onCreateAll} disabled={busy}><Bi k={busy ? 'chat.creating' : 'chat.createAll'} vars={{ n: ready }} /></button>
        )}
        {selected?.kind === 'draft' && (
          <DraftCard key={selected.id} view={selected.view} project={projectOf(selected)} files={files} creating={busy}
            onConfirm={() => onCreate(selected.view.key)} onMore={onMore} />
        )}
        {selected?.kind === 'request' && <RequestReview key={selected.id} request={selected.ref} project={projectOf(selected)} />}
      </div>
    </aside>
  );
}
