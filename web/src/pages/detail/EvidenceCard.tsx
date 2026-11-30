import { useState } from 'react';
import {
  criterionItems, elementItems, isEvidenceLink, type AcceptOverrideDecision, type ElementItem, type AcceptReviewRow, type AcceptRowStatus, type AttachmentDto, type EvidenceItem, type RequestDetail,
} from '@shared';
import { api, fileUrl } from '../../api';
import { errorText, useToast } from '../../components/ui';
import { Bi } from '../../i18n/Bi';
import type { Key } from '../../i18n';

const STATUS_TEXT: Record<AcceptRowStatus, Key> = {
  met: 'ec.met', not_met: 'ec.not_met', needs_evidence: 'ec.needs_evidence', external: 'ec.external',
};
const STATUS_TONE: Record<AcceptRowStatus, string> = { met: 'ok', not_met: 'bad', needs_evidence: 'warn', external: 'info' };
const OVERRIDE_TEXT: Record<Exclude<AcceptOverrideDecision, 'cleared'>, Key> = {
  met: 'ec.setMet', not_met: 'ec.setNotMet', dismissed: 'ec.dismissed',
};
const EFFECTIVE_TEXT = { pass: 'ec.pass', missing_evidence: 'ec.missing_evidence', fail: 'ec.fail' } as const;

interface Props { request: RequestDetail; onChange: (next: RequestDetail) => void }

/**
 * The delivery's evidence criterion by criterion (RT-0396), with the AI acceptance check's conclusion and what is still
 * missing for each one. The owner and the requester can set a conclusion right or dismiss it, with a reason.
 */
export function EvidenceCard({ request, onChange }: Props) {
  // Boxes per criterion stay aligned to the criteria; picked elements (Orca F2) are listed after them.
  const items = criterionItems(request.evidence_items);
  const elements = elementItems(request.evidence_items);
  const review = request.accept_review;
  if (items.length === 0 && !review && elements.length === 0) return null;
  const files = new Map(request.attachments.map((f) => [f.id, f]));
  const count = Math.max(items.length, review?.rows.length ?? 0);
  return (
    <section className="card evidence-card" aria-labelledby="evidence-card-title">
      <div className="card-head">
        <h2 id="evidence-card-title"><Bi k="ec.title" /></h2>
        {review && <span className={`pill ev-${review.effective}`}><Bi k="ec.aiReview" ai /> <Bi k={EFFECTIVE_TEXT[review.effective]} /></span>}
        {review && !review.current && <span className="pill"><Bi k="ec.stale" /></span>}
      </div>
      <div className="card-body">
        {review?.summary && <p className="muted">{review.summary}</p>}
        {count > 0 && <ol className="evidence-list">
          {Array.from({ length: count }, (_, index) => (
            <EvidenceRow
              key={index} index={index} item={items[index]} row={review?.rows[index]} files={files}
              onOverride={review?.can_override ? async (decision, note) => {
                onChange(await api.overrideAccept(request.id, { check_id: review.check_id, index, decision, note }));
              } : undefined}
            />
          ))}
        </ol>}
        {elements.length > 0 && <ElementList items={elements} files={files} />}
      </div>
    </section>
  );
}

/** Picked elements (Orca F2): selector, where and by whom, the cropped picture, the computed style and the redacted HTML. */
function ElementList({ items, files }: { items: ElementItem[]; files: Map<string, AttachmentDto> }) {
  return (
    <section className="evidence-elements" aria-labelledby="evidence-elements-title">
      <h3 id="evidence-elements-title"><Bi k="ec.elements" /></h3>
      <ul className="evidence-element-list">
        {items.map((item, index) => {
          const { selector, origin, box, by, style, html } = item.element;
          const shot = item.attachment_ids.find((id) => files.has(id));
          const styles = Object.entries(style);
          return (
            <li key={`${index}-${selector}`} className="evidence-element">
              <p><code className="evidence-selector">{selector}</code></p>
              <p className="muted">{origin} · {Math.round(box.w)}×{Math.round(box.h)} px · {by}</p>
              {shot && (
                <a href={fileUrl(shot)} target="_blank" rel="noopener noreferrer" className="evidence-element-shot">
                  <img src={fileUrl(shot)} alt={selector} loading="lazy" />
                </a>
              )}
              {styles.length > 0 && (
                <table className="evidence-style">
                  <caption><Bi k="ec.elementStyle" /></caption>
                  <tbody>
                    {styles.map(([key, value]) => <tr key={key}><th scope="row">{key}</th><td>{value}</td></tr>)}
                  </tbody>
                </table>
              )}
              {html && (
                <details>
                  <summary><Bi k="ec.elementHtml" /></summary>
                  <pre className="pre evidence-element-html">{html}</pre>
                </details>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}

interface RowProps {
  index: number; item?: EvidenceItem; row?: AcceptReviewRow; files: Map<string, AttachmentDto>;
  onOverride?: (decision: AcceptOverrideDecision, note: string) => Promise<void>;
}

function EvidenceRow({ index, item, row, files, onOverride }: RowProps) {
  const criterion = item?.criterion || row?.criterion || `Tiêu chí ${index + 1}`;
  return (
    <li className="evidence-row">
      <h3>{criterion}</h3>
      {item && (item.na
        ? <p><span className="pill"><Bi k="eb.na" /></span> {item.text}</p>
        : (
          <div className="evidence-given">
            {item.text && <p className="pre">{item.text}</p>}
            {item.links.filter(isEvidenceLink).map((link) => (
              <a key={link} href={link} target="_blank" rel="noopener noreferrer" className="evidence-link">{link}</a>
            ))}
            {item.attachment_ids.length > 0 && (
              <ul className="evidence-file-list">
                {item.attachment_ids.map((id) => {
                  const file = files.get(id);
                  return <li key={id}>{file ? <a href={fileUrl(id)} target="_blank" rel="noopener noreferrer">{file.filename}</a> : <span className="muted"><Bi k="ec.fileGone" /></span>}</li>;
                })}
              </ul>
            )}
          </div>
        ))}
      {!item && <p className="muted"><Bi k="ec.noBox" /></p>}
      {row && <Verdict index={index} row={row} onOverride={onOverride} />}
    </li>
  );
}

function Verdict({ index, row, onOverride }: { index: number; row: AcceptReviewRow; onOverride?: RowProps['onOverride'] }) {
  const toast = useToast();
  const [choice, setChoice] = useState<Exclude<AcceptOverrideDecision, 'cleared'> | null>(null);
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const send = async (decision: AcceptOverrideDecision, reason: string) => {
    if (!onOverride) return;
    setBusy(true);
    try {
      await onOverride(decision, reason);
      setChoice(null);
      setNote('');
      toast('Đã ghi phần sửa kết luận.');
    } catch (error) { toast(errorText(error), true); } finally { setBusy(false); }
  };
  const noteId = `ov-${index}-note`;
  return (
    <div className={`evidence-verdict ev-${STATUS_TONE[row.status]}${row.override ? ' overridden' : ''}`}>
      <p>
        <span className="evidence-verdict-label"><Bi k="ec.verdict" ai /></span> <strong><Bi k={STATUS_TEXT[row.status]} /></strong>
        {row.evidence && <> — {row.evidence}</>}
      </p>
      {row.status !== 'met' && row.needed && <p><span className="evidence-verdict-label"><Bi k="ec.needed" /></span> {row.needed}</p>}
      {row.override && (
        <p className="evidence-override">
          <strong><Bi k={OVERRIDE_TEXT[row.override.decision]} /></strong> <Bi k="ec.by" /> {row.override.actor}{row.override.note ? `: ${row.override.note}` : ''}
          {onOverride && <> <button type="button" className="btn ghost sm" disabled={busy} onClick={() => void send('cleared', '')}><Bi k="ec.follow" ai /></button></>}
        </p>
      )}
      {onOverride && !row.override && !choice && (
        <div className="row evidence-actions">
          {row.status !== 'met' && <button type="button" className="btn ghost sm" onClick={() => setChoice('met')}><Bi k="ec.toMet" /></button>}
          {row.status !== 'not_met' && <button type="button" className="btn ghost sm" onClick={() => setChoice('not_met')}><Bi k="ec.toNotMet" /></button>}
          <button type="button" className="btn ghost sm" onClick={() => setChoice('dismissed')}><Bi k="ec.dismiss" /></button>
        </div>
      )}
      {choice && (
        <form className="evidence-override-form" onSubmit={(e) => { e.preventDefault(); void send(choice, note); }}>
          <label htmlFor={noteId}><Bi k="ec.reason" /> (<Bi k={OVERRIDE_TEXT[choice]} />)</label>
          <input id={noteId} className="input" value={note} onChange={(e) => setNote(e.target.value)} maxLength={500} autoFocus />
          <div className="row">
            <button type="submit" className="btn primary sm" disabled={busy || note.trim().length < 5}><Bi k="btn.save" /></button>
            <button type="button" className="btn ghost sm" onClick={() => setChoice(null)}><Bi k="btn.cancel" /></button>
          </div>
        </form>
      )}
    </div>
  );
}
