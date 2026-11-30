import { useEffect, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import type { AcceptFormDto, AttachmentDto, RequestDetail } from '@shared';
import { ApiError, api } from '../../api';
import { useMe } from '../../App';
import { Dialog, Field, errorText, useToast } from '../../components/ui';
import { Bi } from '../../i18n/Bi';
import { both, tip, type Key, type Vars } from '../../i18n';
import { AutoEvidenceList, AutoEvidenceStatus } from './AutoEvidence';
import {
  acceptFieldId, acceptPayload, acceptProblems, initialAcceptDraft, ownerAcceptAllDraft, type AcceptDraft, type AcceptProblem,
} from './acceptForm';

interface Props { request: RequestDetail; onChange: (next: RequestDetail) => void; close: () => void }

/**
 * Acceptance with one field per piece of information (RT-1440, ADR 0154): where it was checked, a "met" tick and a note
 * for every criterion, a reason for each AI line still open, the on-site confirmation and screenshots, with the
 * evidence the hub gathered shown above. "Kiểm tra lại" lists what is missing; the server checks the same rules again.
 */
export function AcceptDialog({ request, onChange, close }: Props) {
  const query = useQuery({
    queryKey: ['accept-form', request.id, request.delivered_at],
    queryFn: () => api.acceptForm(request.id),
  });
  const title = <Bi k="acc.title" vars={{ code: request.code }} />;
  if (query.data) return <AcceptForm form={query.data} request={request} onChange={onChange} close={close} />;
  const footer = <button type="button" className="btn ghost" onClick={close}><Bi k="btn.close" /></button>;
  return (
    <Dialog title={title} onClose={close} footer={footer}>
      {query.isError
        ? <p className="evidence-summary" role="alert">{errorText(query.error)}</p>
        : <p className="muted" role="status"><Bi k="acc.loading" /></p>}
    </Dialog>
  );
}

/** Label of a field in the summary of what is missing. */
function fieldLabel(field: string): { key: Key; vars?: Vars } {
  const [kind = '', index = ''] = field.split('.');
  if (kind === 'crit') return { key: 'acc.criterion', vars: { n: Number(index) + 1 } };
  if (kind === 'waiver') return { key: 'acc.lineShort', vars: { n: Number(index) } };
  const plain: Record<string, Key> = { place: 'acc.place', waiver_reason: 'acc.noVerdict', confirmation: 'acc.partnerCheck', note: 'acc.note' };
  return { key: plain[kind] ?? 'acc.note' };
}

const problemText = (problem: AcceptProblem | undefined): string | undefined => (problem ? tip(problem.key, problem.vars) : undefined);

function AcceptForm({ form, request, onChange, close }: Props & { form: AcceptFormDto }) {
  const toast = useToast();
  const me = useMe();
  const [draft, setDraft] = useState<AcceptDraft>(() => initialAcceptDraft(form));
  const [reviewed, setReviewed] = useState(false);
  const [reviewRun, setReviewRun] = useState(0);
  const [busy, setBusy] = useState(false);
  const [serverFields, setServerFields] = useState<Record<string, string>>({});
  const resultRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (reviewRun > 0) resultRef.current?.scrollIntoView({ block: 'nearest' });
  }, [reviewRun]);
  const problems = acceptProblems(form, draft);
  const ready = reviewed && problems.size === 0;
  const shown = (field: string): string | undefined => (reviewed ? problemText(problems.get(field)) : undefined);
  const set = (patch: Partial<AcceptDraft>) => setDraft((d) => ({ ...d, ...patch }));
  const setCheck = (index: number, patch: Partial<AcceptDraft['checks'][number]>) =>
    setDraft((d) => ({ ...d, checks: d.checks.map((c, i) => (i === index ? { ...c, ...patch } : c)) }));
  const submit = async (next: AcceptDraft = draft) => {
    setBusy(true);
    try {
      onChange(await api.act(request.id, acceptPayload(form, next)));
      toast('Nghiệm thu: đã ghi nhận.');
      close();
    } catch (error) {
      setServerFields(error instanceof ApiError ? error.fields ?? {} : {});
      toast(errorText(error), true);
    } finally { setBusy(false); }
  };
  const footer = (
    <>
      <button type="button" className="btn ghost" onClick={close}><Bi k="btn.close" /></button>
      <button type="button" className={`btn ${ready ? 'ghost' : 'primary'}`} onClick={() => { setReviewed(true); setReviewRun((n) => n + 1); }}><Bi k="dv.recheck" /></button>
      {me.user.role === 'owner' && (
        <button type="button" className="btn primary" disabled={busy} onClick={() => void submit(ownerAcceptAllDraft(form, me.user.email))}><Bi k="acc.all" /></button>
      )}
      {ready && <button type="button" className="btn primary" disabled={busy} onClick={() => void submit()}><Bi k="acc.send" /></button>}
    </>
  );
  return (
    <Dialog title={<Bi k="acc.title" vars={{ code: request.code }} />} onClose={close} footer={footer}>
      <div ref={resultRef}>
        {reviewed && problems.size > 0 && (
          <div className="evidence-summary" role="alert">
            <p><strong><Bi k="acc.missing" vars={{ n: problems.size }} /></strong></p>
            <ul>
              {[...problems.entries()].map(([field, problem]) => {
                const label = fieldLabel(field);
                return (
                  <li key={field}>
                    <a href={`#${acceptFieldId(field)}`} onClick={(e) => { e.preventDefault(); document.getElementById(acceptFieldId(field))?.focus(); }}>
                      <Bi k={label.key} vars={label.vars} />
                    </a>: <Bi k={problem.key} vars={problem.vars} />
                  </li>
                );
              })}
            </ul>
          </div>
        )}
        {ready && <p className="evidence-ready" role="status"><Bi k="acc.ready" /></p>}
      </div>
      <section className="accept-evidence" aria-labelledby="acc-evidence-heading">
        <h3 id="acc-evidence-heading"><Bi k="ae.title" /></h3>
        <AutoEvidenceStatus evidence={form.evidence} />
        <AutoEvidenceList evidence={form.evidence} />
        <p className="muted"><Bi k={form.evidence_accept ? 'ae.rule' : 'ae.ruleOff'} /></p>
      </section>
      <Field label={<Bi k="acc.place" />} required error={shown('place') ?? serverFields.place} hint={<Bi k="acc.placeHint" />}>
        <input id={acceptFieldId('place')} className="input" value={draft.place} onChange={(e) => set({ place: e.target.value })} />
      </Field>
      {form.criteria.length > 0 && (
        <section className="evidence-boxes" aria-labelledby="acc-criteria-heading">
          <h3 id="acc-criteria-heading"><Bi k="acc.criteria" /></h3>
          <p className="muted"><Bi k="acc.notMetHint" /></p>
          {form.criteria.map((criterion, index) => {
            const error = shown(`crit.${index}`);
            return (
              <fieldset key={index} className={`evidence-box${error ? ' has-gap' : ''}`}>
                <legend><Bi k="acc.criterion" vars={{ n: index + 1 }} /> <span className="evidence-criterion">— {criterion}</span></legend>
                <label className="accept-met">
                  <input
                    id={acceptFieldId(`crit.${index}`)} type="checkbox" checked={draft.checks[index]?.met ?? false}
                    onChange={(e) => setCheck(index, { met: e.target.checked })}
                  /> <Bi k="acc.met" />
                </label>
                {error && <p className="accept-error" role="alert">{error}</p>}
                <Field label={<Bi k="acc.critNote" />} optional>
                  <input className="input" value={draft.checks[index]?.note ?? ''} onChange={(e) => setCheck(index, { note: e.target.value })} />
                </Field>
              </fieldset>
            );
          })}
        </section>
      )}
      {form.open_lines.length > 0 && (
        <section className="evidence-boxes" aria-labelledby="acc-ai-heading">
          <h3 id="acc-ai-heading"><Bi k="acc.aiOpen" /></h3>
          <p className="muted"><Bi k="acc.aiOpenHint" /></p>
          {form.open_lines.map((open) => (
            <Field
              key={open.line} label={<Bi k="acc.line" vars={{ n: open.line, criterion: open.criterion }} />}
              required={form.ai_gate === 'refuse'} optional={form.ai_gate !== 'refuse'} error={shown(`waiver.${open.line}`) ?? serverFields.waivers}
              hint={open.needed ? <Bi k="acc.needed" vars={{ needed: open.needed }} /> : undefined}
            >
              <textarea
                id={acceptFieldId(`waiver.${open.line}`)} className="textarea" rows={2} placeholder={both('acc.waiver')}
                value={draft.waivers[open.line] ?? ''} onChange={(e) => set({ waivers: { ...draft.waivers, [open.line]: e.target.value } })}
              />
            </Field>
          ))}
        </section>
      )}
      {form.no_verdict && (
        <Field label={<Bi k="acc.noVerdict" />} required={form.ai_gate === 'refuse'} optional={form.ai_gate !== 'refuse'} error={shown('waiver_reason')}>
          <textarea id={acceptFieldId('waiver_reason')} className="textarea" rows={2} value={draft.waiverReason} onChange={(e) => set({ waiverReason: e.target.value })} />
        </Field>
      )}
      {form.partner_check && (
        <Field
          label={<Bi k="acc.partnerCheck" />} required={form.partner_gate === 'refuse'} optional={form.partner_gate !== 'refuse'}
          error={shown('confirmation') ?? serverFields.note} hint={<>{form.partner_check}</>}
        >
          <textarea
            id={acceptFieldId('confirmation')} className="textarea" rows={2} placeholder={both('acc.confirm')}
            value={draft.confirmation} onChange={(e) => set({ confirmation: e.target.value })}
          />
        </Field>
      )}
      <AcceptFiles requestId={request.id} files={draft.files} onChange={(files) => set({ files })} />
      <Field label={<Bi k="acc.note" />} optional error={shown('note')} hint={<Bi k="sp.inTimeline" />}>
        <textarea id={acceptFieldId('note')} className="textarea" value={draft.note} onChange={(e) => set({ note: e.target.value })} />
      </Field>
    </Dialog>
  );
}

/** Screenshots of the accepted result: drafts of the request until the accept is sent, then attached to its note. */
function AcceptFiles({ requestId, files, onChange }: { requestId: number; files: AttachmentDto[]; onChange: (files: AttachmentDto[]) => void }) {
  const me = useMe();
  const toast = useToast();
  const picker = useRef<HTMLInputElement>(null);
  const [uploading, setUploading] = useState(false);
  const upload = async (list: FileList | null) => {
    if (!list?.length) return;
    setUploading(true);
    const added: AttachmentDto[] = [];
    try {
      for (const file of [...list]) added.push(await api.upload(requestId, file, true));
    } catch (failure) {
      toast(errorText(failure), true);
    } finally {
      setUploading(false);
      if (added.length) onChange([...files, ...added]);
    }
  };
  const remove = async (file: AttachmentDto) => {
    try {
      await api.removeFile(file.id);
      onChange(files.filter((f) => f.id !== file.id));
    } catch (failure) { toast(errorText(failure), true); }
  };
  return (
    <section className="evidence-files" aria-labelledby="acc-files-heading">
      <h3 id="acc-files-heading"><Bi k="acc.files" /></h3>
      <button type="button" className="btn sm" disabled={uploading} aria-describedby="acc-files-privacy" onClick={() => picker.current?.click()}>
        <Bi k={uploading ? 'eb.uploading' : 'acc.attach'} />
      </button>
      <input
        ref={picker} type="file" multiple hidden tabIndex={-1} aria-hidden="true"
        accept={me.upload.extensions.map((e) => `.${e}`).join(',')}
        onChange={(e) => { void upload(e.target.files); e.target.value = ''; }}
      />
      <p className="evidence-privacy" id="acc-files-privacy"><Bi k="eb.privacy" /></p>
      {files.length > 0 && (
        <ul className="evidence-file-list">
          {files.map((file) => (
            <li key={file.id}>
              <span>{file.filename}</span>
              <button type="button" className="btn ghost sm" onClick={() => void remove(file)} aria-label={both('eb.removeFile', { name: file.filename })}><Bi k="eb.remove" /></button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
