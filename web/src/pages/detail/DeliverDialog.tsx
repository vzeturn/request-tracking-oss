import { useEffect, useRef, useState } from 'react';
import { criteriaOf, emptyEvidence, evidenceProblems, type RequestDetail } from '@shared';
import { ApiError, api } from '../../api';
import { Dialog, Field, errorText, useToast } from '../../components/ui';
import { EvidenceBox, draftToItem, evidenceTextId, type EvidenceDraft } from './EvidenceBox';
import { Bi } from '../../i18n/Bi';

interface Props { request: RequestDetail; onChange: (next: RequestDetail) => void; close: () => void }

const SOLUTION_MIN = 10;

/** Boxes for every criterion, starting from the previous delivery's evidence when it is a redelivery. */
function initialDrafts(request: RequestDetail): EvidenceDraft[] {
  const previous = request.evidence_items;
  const posted = new Map(request.attachments.map((file) => [file.id, file]));
  return criteriaOf(request.acceptance_criteria).map((criterion, index) => {
    const before = previous.find((p) => p.criterion === criterion) ?? previous[index];
    const item = before ? { ...before, criterion } : emptyEvidence(criterion);
    // Files of the previous delivery that are still there carry over; removed ones drop out.
    const files = item.attachment_ids.flatMap((id) => { const file = posted.get(id); return file ? [file] : []; });
    return { item, linksText: item.links.join(' '), files };
  });
}

/**
 * Delivery with evidence per acceptance criterion (RT-0396). "Kiểm tra lại" reviews the form first: what is missing
 * shows next to each box and in a summary at the top whose links move focus to the box; the delivery can be sent only
 * when nothing is missing. The server checks the same rules again.
 */
export function DeliverDialog({ request, onChange, close }: Props) {
  const toast = useToast();
  const [solution, setSolution] = useState(request.solution);
  const [result, setResult] = useState(request.result);
  const [note, setNote] = useState('');
  const [drafts, setDrafts] = useState(() => initialDrafts(request));
  const [reviewed, setReviewed] = useState(false);
  // Bumped by each "Kiểm tra lại": brings the result (summary or "ready") into view and to the screen reader.
  const [reviewRun, setReviewRun] = useState(0);
  const resultRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (reviewRun > 0) resultRef.current?.scrollIntoView({ block: 'nearest' });
  }, [reviewRun]);
  const [busy, setBusy] = useState(false);
  const [serverFields, setServerFields] = useState<Record<string, string>>({});
  const criteria = drafts.map((d) => d.item.criterion);
  const items = drafts.map(draftToItem);
  const problems = evidenceProblems(criteria, items);
  const fieldProblems: Record<string, string> = {
    ...(solution.trim().length < SOLUTION_MIN ? { solution: `Nhập ít nhất ${SOLUTION_MIN} ký tự.` } : {}),
    ...(result.trim().length < SOLUTION_MIN ? { result: `Nhập ít nhất ${SOLUTION_MIN} ký tự.` } : {}),
  };
  const shown = (key: string, local?: string): string | undefined => (reviewed ? local : undefined) || serverFields[key] || undefined;
  const missing = problems.size + Object.keys(fieldProblems).length;
  const ready = reviewed && missing === 0;
  const update = (index: number, next: EvidenceDraft) => {
    setDrafts((all) => all.map((d, i) => (i === index ? next : d)));
    setServerFields((f) => { const { [`evidence.${index}`]: _drop, ...rest } = f; return rest; });
  };
  const focusBox = (index: number) => document.getElementById(evidenceTextId(index))?.focus();
  const submit = async () => {
    setBusy(true);
    try {
      onChange(await api.act(request.id, { action: 'deliver', note, solution, result, ...(criteria.length ? { evidence: items } : {}) }));
      toast('Bàn giao: đã ghi nhận.');
      close();
    } catch (error) {
      setServerFields(error instanceof ApiError ? error.fields ?? {} : {});
      toast(errorText(error), true);
    } finally { setBusy(false); }
  };
  return (
    <Dialog title={<Bi k="dv.title" vars={{ code: request.code }} />} onClose={close} footer={(
      <>
        <button type="button" className="btn ghost" onClick={close}><Bi k="btn.close" /></button>
        <button type="button" className={`btn ${ready ? 'ghost' : 'primary'}`} onClick={() => { setReviewed(true); setReviewRun((n) => n + 1); }}><Bi k="dv.recheck" /></button>
        {ready && <button type="button" className="btn primary" disabled={busy} onClick={() => void submit()}><Bi k="dv.send" /></button>}
      </>
    )}>
      <div ref={resultRef}>
      {reviewed && missing > 0 && (
        <div className="evidence-summary" role="alert">
          <p><strong><Bi k="dv.missing" /></strong>{problems.size > 0 ? ` bằng chứng ở ${problems.size} tiêu chí` : ''}{problems.size > 0 && Object.keys(fieldProblems).length > 0 ? ' và' : ''}{Object.keys(fieldProblems).length > 0 ? ' phần giải pháp, kết quả' : ''}:</p>
          <ul>
            {[...problems.entries()].map(([index, problem]) => (
              <li key={index}>
                <a href={`#${evidenceTextId(index)}`} onClick={(e) => { e.preventDefault(); focusBox(index); }}><Bi k="dv.criterion" vars={{ n: index + 1 }} /></a>: {problem}
              </li>
            ))}
          </ul>
        </div>
      )}
      {reviewed && ready && <p className="evidence-ready" role="status"><Bi k="dv.ready" vars={{ n: criteria.length }} /></p>}
      </div>
      <Field label={<Bi k="dv.solution" />} required error={shown('solution', fieldProblems.solution)} hint={<Bi k="dv.solutionHint" />}>
        <textarea className="textarea" value={solution} onChange={(e) => setSolution(e.target.value)} />
      </Field>
      <Field label={<Bi k="d.result" />} required error={shown('result', fieldProblems.result)} hint={<Bi k="dv.resultHint" />}>
        <textarea className="textarea" value={result} onChange={(e) => setResult(e.target.value)} />
      </Field>
      {drafts.length > 0 && (
        <section className="evidence-boxes" aria-labelledby="ev-heading">
          <h3 id="ev-heading"><Bi k="dv.evidence" /></h3>
          {drafts.map((draft, index) => (
            <EvidenceBox
              key={index} index={index} requestId={request.id} draft={draft}
              error={shown(`evidence.${index}`, problems.get(index)) ?? ''} onChange={(next) => update(index, next)}
            />
          ))}
        </section>
      )}
      <Field label={<Bi k="sp.noteDeliver" />} optional error={serverFields.note} hint={<Bi k="sp.inTimeline" />}>
        <textarea className="textarea" value={note} onChange={(e) => setNote(e.target.value)} />
      </Field>
    </Dialog>
  );
}
