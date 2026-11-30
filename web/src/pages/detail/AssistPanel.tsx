import { useMutation } from '@tanstack/react-query';
import { useId, useRef, useState } from 'react';
import type { AssistKind } from '@shared';
import { api } from '../../api';
import { AiMark } from '../../components/AiMark';
import { Icon } from '../../components/Icon';
import { errorText, useToast } from '../../components/ui';
import './assist.css';
import { Bi } from '../../i18n/Bi';
import { both, t, type Key } from '../../i18n';

const QUESTION_MAX = 500;
const TITLES: Record<AssistKind, Key> = { summary: 'as.summary', ask: 'as.ask', draft: 'as.draft' };

interface Output { id: number; kind: AssistKind; text: string; why: string; used: string[] }
type Failure = { reason: string } | null;

/**
 * Puts a draft into the request's own comment box (it is never posted from here): opens the timeline tab, writes the text
 * the way typing would (so the composer's state follows) and focuses it. False when the composer is not on the page.
 */
export function prefillComposer(text: string): boolean {
  if (location.hash !== '#reply') location.hash = '#reply'; // opens the timeline tab; its handler focuses the box
  const box = document.querySelector<HTMLTextAreaElement>('.tl-card .composer textarea');
  if (!box) return false;
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
  setter?.call(box, text);
  box.dispatchEvent(new Event('input', { bubbles: true }));
  requestAnimationFrame(() => { box.scrollIntoView({ behavior: 'smooth', block: 'center' }); box.focus({ preventScroll: true }); });
  return true;
}

/**
 * "Trợ lý AI" (RT-0518 A3), staff only: a summary of the request, an answer to a question about it, or a draft reply to the
 * requester. Each result has "Vì sao?" (what it relied on), "Sửa" (edit the text; a draft can go into the comment box)
 * and "Bỏ". Nothing is saved or posted by the assistant.
 */
export function AssistPanel({ requestId }: { requestId: number }) {
  const toast = useToast();
  const serial = useRef(0);
  const questionId = useId();
  const [outputs, setOutputs] = useState<Output[]>([]);
  const [failure, setFailure] = useState<Failure>(null);
  const [asking, setAsking] = useState(false);
  const [question, setQuestion] = useState('');
  const run = useMutation({
    mutationFn: (v: { kind: AssistKind; question?: string }) => api.assist(requestId, v.kind, v.question),
    onSuccess: (result, v) => {
      if (!result.ok) { setFailure({ reason: result.reason }); return; }
      setFailure(null);
      serial.current += 1;
      setOutputs((list) => [{ id: serial.current, kind: v.kind, text: result.text, why: result.why, used: result.used }, ...list]);
      if (v.kind === 'ask') setQuestion('');
    },
    onError: (error) => setFailure({ reason: errorText(error) }),
  });
  const busy = run.isPending;
  const ask = () => { if (question.trim()) run.mutate({ kind: 'ask', question: question.trim() }); };
  const drop = (id: number) => setOutputs((list) => list.filter((o) => o.id !== id));
  return (
    <section className="card assist" aria-labelledby="assist-title" aria-busy={busy} data-testid="assist-card">
      <div className="card-head">
        <h2 id="assist-title"><Icon name="sparkle" size={16} /><Bi k="as.title" ai /></h2>
        <span className="hint"><Bi k="as.scope" /> <AiMark /></span>
      </div>
      <div className="card-body stack-s">
        <div className="assist-buttons">
          <button type="button" className="btn sm" disabled={busy} onClick={() => run.mutate({ kind: 'summary' })}><Bi k="as.summarize" /></button>
          <button type="button" className="btn sm" disabled={busy} aria-expanded={asking} onClick={() => setAsking(!asking)}><Bi k="as.askBtn" /></button>
          <button type="button" className="btn sm" disabled={busy} onClick={() => run.mutate({ kind: 'draft' })}><Bi k="as.draftBtn" /></button>
        </div>
        {asking && (
          <form className="stack-s" onSubmit={(e) => { e.preventDefault(); ask(); }}>
            <label className="small" htmlFor={questionId}><Bi k="as.question" /></label>
            <textarea
              id={questionId} className="textarea" rows={2} value={question} maxLength={QUESTION_MAX} disabled={busy}
              placeholder={t('as.questionPh')} onChange={(e) => setQuestion(e.target.value)}
            />
            <div className="spread">
              <span className="hint num">{question.length}/{QUESTION_MAX}</span>
              <button type="submit" className="btn sm primary" disabled={busy || question.trim() === ''}><Bi k="as.askGo" /></button>
            </div>
          </form>
        )}
        {busy && <p className="muted small" role="status" data-testid="assist-loading"><Bi k="as.reading" ai /></p>}
        {failure && !busy && (
          <p className="assist-fail small" role="alert" data-testid="assist-fallback">
            {failure.reason} <button type="button" className="btn sm ghost" onClick={() => setFailure(null)}><Bi k="btn.close" /></button>
          </p>
        )}
        {outputs.map((o) => (
          <AssistResultView
            key={o.id} output={o} onDrop={() => drop(o.id)}
            onToComposer={(text) => { if (prefillComposer(text)) toast('Đã đưa vào ô bình luận. Xem lại rồi bấm Gửi; trợ lý không tự đăng.'); else toast('Không thấy ô bình luận trên trang này.', true); }}
          />
        ))}
      </div>
    </section>
  );
}

function AssistResultView({ output, onDrop, onToComposer }: { output: Output; onDrop: () => void; onToComposer: (text: string) => void }) {
  const toast = useToast();
  const [why, setWhy] = useState(false);
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState(output.text);
  const label = TITLES[output.kind];
  const copy = () => {
    navigator.clipboard.writeText(text).then(() => toast('Đã sao chép.'), (error: unknown) => toast(errorText(error), true));
  };
  return (
    <article className="assist-out" data-testid="assist-output" aria-label={both(label)}>
      <p className="assist-kind small"><AiMark /> <b><Bi k={label} /></b></p>
      {editing
        ? <textarea className="textarea" rows={6} value={text} aria-label={both('as.edit', { name: t(label).toLowerCase() })} onChange={(e) => setText(e.target.value)} />
        : <p className="pre assist-text" data-testid="assist-text">{text}</p>}
      <div className="assist-actions">
        <button type="button" className="btn sm ghost" aria-expanded={why} onClick={() => setWhy(!why)}><Bi k="as.why" /></button>
        <button type="button" className="btn sm ghost" aria-expanded={editing} onClick={() => setEditing(!editing)}><Bi k={editing ? 'as.done' : 'btn.edit'} /></button>
        {output.kind === 'draft' && <button type="button" className="btn sm" disabled={text.trim() === ''} onClick={() => onToComposer(text)}><Bi k="as.toComposer" /></button>}
        {output.kind !== 'draft' && <button type="button" className="btn sm ghost" onClick={copy}><Bi k="btn.copy" /></button>}
        <button type="button" className="btn sm ghost" onClick={onDrop}><Bi k="btn.remove" /></button>
      </div>
      {why && (
        <div className="assist-why small" data-testid="assist-why">
          <p><b><Bi k="as.reason" /></b> {output.why}</p>
          <p><b><Bi k="as.used" /></b> {output.used.length ? output.used.join(' · ') : <Bi k="as.unspecified" />}.</p>
          <p className="muted"><Bi k="as.caveat" ai /></p>
        </div>
      )}
    </article>
  );
}
