import { useState } from 'react';
import {
  INVESTIGATION_STAGES, TERMINAL_STATUSES, resumeText,
  type InvestigationDto, type InvestigationStage, type RequestDetail,
} from '@shared';
import { ApiError, api } from '../../api';
import { Dialog, Field, dayTime, errorText, useToast } from '../../components/ui';
import { Bi } from '../../i18n/Bi';
import { both, t } from '../../i18n';

interface Props { request: RequestDetail; onChange: (next: RequestDetail) => void; staff: boolean }

const OPEN = ['approved', 'in_progress', 'needs_info'];

/** "2026-11-18T17:00" in Vietnam time, for a datetime-local input. */
function localInput(iso: string): string {
  const shifted = new Date(new Date(iso).getTime() + 7 * 3_600_000);
  return shifted.toISOString().slice(0, 16);
}

function ReportDialog({ request, onChange, close, last }: Omit<Props, 'staff'> & { close: () => void; last: InvestigationDto | undefined }) {
  const toast = useToast();
  const [stage, setStage] = useState<InvestigationStage>(last?.stage ?? 'investigating');
  const [findings, setFindings] = useState(last?.findings ?? '');
  const [impact, setImpact] = useState(last?.impact ?? '');
  const [workaround, setWorkaround] = useState(last?.workaround ?? '');
  const [message, setMessage] = useState(last?.customer_message ?? '');
  const [eta, setEta] = useState(last ? localInput(last.eta) : '');
  const [fields, setFields] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const ready = findings.trim().length >= 10 && message.trim().length >= 10 && eta !== '';
  const submit = async () => {
    setBusy(true);
    try {
      onChange(await api.investigation(request.id, {
        stage, findings, impact, workaround, customer_message: message, eta: `${eta}:00+07:00`,
      }));
      toast('Đã gửi cập nhật điều tra cho người gửi yêu cầu.');
      close();
    } catch (error) {
      setFields(error instanceof ApiError ? error.fields ?? {} : {});
      toast(errorText(error), true);
    } finally { setBusy(false); }
  };
  return (
    <Dialog title={<Bi k="iv.dialog" vars={{ code: request.code }} />} onClose={close} footer={(
      <>
        <button type="button" className="btn ghost" onClick={close}><Bi k="btn.close" /></button>
        <button type="button" className="btn primary" disabled={busy || !ready} onClick={() => void submit()}><Bi k="iv.send" /></button>
      </>
    )}>
      <div className="grid-2">
        <Field label={<Bi k="iv.stage" />} required error={fields.stage}>
          <select className="input" value={stage} onChange={(e) => setStage(e.target.value as InvestigationStage)}>
            {INVESTIGATION_STAGES.map((s) => <option key={s} value={s}>{t(`investigation.${s}`)}</option>)}
          </select>
        </Field>
        <Field label={<Bi k="iv.etaVn" />} required error={fields.eta}>
          <input className="input num" type="datetime-local" value={eta} onChange={(e) => setEta(e.target.value)} />
        </Field>
      </div>
      <Field label={<Bi k="iv.findings" />} required error={fields.findings} hint={<Bi k="iv.findingsHint" />}>
        <textarea className="textarea" value={findings} onChange={(e) => setFindings(e.target.value)} />
      </Field>
      <Field label={<Bi k="iv.impact" />} optional error={fields.impact} hint={<Bi k="iv.impactHint" />}>
        <textarea className="textarea" value={impact} onChange={(e) => setImpact(e.target.value)} />
      </Field>
      <Field label={<Bi k="iv.workaround" />} optional error={fields.workaround}>
        <textarea className="textarea" value={workaround} onChange={(e) => setWorkaround(e.target.value)} />
      </Field>
      <Field label={<Bi k="iv.message" />} required error={fields.customer_message} hint={<Bi k="iv.messageHint" />}>
        <textarea className="textarea" value={message} onChange={(e) => setMessage(e.target.value)} />
      </Field>
    </Dialog>
  );
}

/**
 * The current state of an incident investigation (ADR 0021): what was found, what to tell the customer and when it
 * should be fixed. Everyone sees it; the team can post a new update.
 */
export function InvestigationCard({ request, onChange, staff }: Props) {
  const toast = useToast();
  const [open, setOpen] = useState(false);
  const [latest, ...earlier] = request.investigations;
  const canReport = staff && OPEN.includes(request.status);
  if (!latest && !(canReport && request.type === 'bug')) return null;
  const overdue = latest && !TERMINAL_STATUSES.includes(request.status) && request.status !== 'delivered' && Date.parse(latest.eta) < Date.now();
  const copy = (text: string) => {
    navigator.clipboard.writeText(text).then(() => toast('Đã sao chép thông báo.')).catch((error: unknown) => toast(errorText(error), true));
  };
  return (
    <section className="card investigation" aria-label={both('iv.title')}>
      <div className="card-head">
        <h2><Bi k="iv.title" /> {latest && <span className="muted small">· {dayTime(latest.created_at)}</span>}</h2>
        {canReport && <button type="button" className="btn sm" onClick={() => setOpen(true)}><Bi k={latest ? 'iv.update' : 'iv.first'} /></button>}
      </div>
      <div className="card-body dl">
        {!latest ? <p className="hint"><Bi k="iv.empty" /></p> : (
          <>
            <div className="triage-facts">
              <div><span><Bi k="iv.stage" /></span><b><span className={`pill ${latest.stage === 'monitoring' ? 'done' : 'doing'}`}><Bi k={`investigation.${latest.stage}`} /></span></b></div>
              <div><span><Bi k="iv.eta" /></span><b className="num">{resumeText(latest.eta)}{overdue && <em> <Bi k="iv.overdue" /></em>}</b></div>
            </div>
            <div><h3><Bi k="iv.findings" /></h3><p className="pre">{latest.findings}</p></div>
            {latest.impact && <div><h3><Bi k="iv.impact" /></h3><p className="pre">{latest.impact}</p></div>}
            {latest.workaround && <div><h3><Bi k="iv.workaround" /></h3><p className="pre">{latest.workaround}</p></div>}
            {latest.customer_message && (
              <div className="banner info">
                <div className="spread"><h3><Bi k="iv.canSend" /></h3><button type="button" className="btn sm ghost" onClick={() => copy(latest.customer_message)}><Bi k="btn.copy" /></button></div>
                <p className="pre">{latest.customer_message}</p>
              </div>
            )}
            {earlier.length > 0 && (
              <details>
                <summary className="small muted"><Bi k="iv.earlier" vars={{ n: earlier.length }} /></summary>
                <ol className="investigation-history">
                  {earlier.map((u) => (
                    <li key={u.id}>
                      <p className="small muted">{dayTime(u.created_at)} · <Bi k={`investigation.${u.stage}`} /> · <Bi k="iv.expected" /> {resumeText(u.eta)}</p>
                      <p className="pre">{u.findings}</p>
                    </li>
                  ))}
                </ol>
              </details>
            )}
          </>
        )}
      </div>
      {open && <ReportDialog request={request} onChange={onChange} close={() => setOpen(false)} last={latest} />}
    </section>
  );
}
