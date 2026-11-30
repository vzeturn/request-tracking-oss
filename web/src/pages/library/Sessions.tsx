import { useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { ApiError, api, type SessionPerson, type StepUpState } from '../../api';
import { Dialog, Field, errorText } from '../../components/ui';
import { StepUpPanel } from './StepUp';
import { Bi } from '../../i18n/Bi';

/**
 * "Cắt phiên" (ADR 0040): an organisation admin signs a person out of every Acme console at once (Cloudflare Access),
 * e.g. after a lost laptop. The next visit needs the e-mail code and Touch ID again. Opened from the people card.
 */

type Stage = { kind: 'form' } | { kind: 'stepup'; state: StepUpState } | { kind: 'done'; auditId: number };

export function RevokeDialog({ person, close }: { person: SessionPerson; close: () => void }) {
  const queryClient = useQueryClient();
  const [stage, setStage] = useState<Stage>({ kind: 'form' });
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const title = <Bi k="ses.title" />;

  const perform = async () => {
    setBusy(true);
    setError('');
    try {
      const result = await api.libraryRevokeSessions({ email: person.email, reason });
      setStage({ kind: 'done', auditId: result.audit_id });
      void queryClient.invalidateQueries({ queryKey: ['library'] });
    } catch (e) {
      if (e instanceof ApiError && e.code === 'STEP_UP') {
        try { setStage({ kind: 'stepup', state: await api.stepUp() }); } catch (inner) { setError(errorText(inner)); }
      } else setError(errorText(e));
    } finally { setBusy(false); }
  };

  const start = async () => {
    setBusy(true);
    setError('');
    try {
      const state = await api.stepUp();
      if (state.fresh) await perform();
      else setStage({ kind: 'stepup', state });
    } catch (e) { setError(errorText(e)); } finally { setBusy(false); }
  };

  if (stage.kind === 'done') {
    return (
      <Dialog title={title} onClose={close} footer={<button type="button" className="btn primary" onClick={close}><Bi k="btn.close" /></button>}>
        <div className="banner ok" role="status">
          <h3><Bi k="ses.done" /></h3>
          <p><Bi k="ses.doneBody" vars={{ email: person.email, id: stage.auditId }} /></p>
        </div>
      </Dialog>
    );
  }

  if (stage.kind === 'stepup') {
    return (
      <Dialog title={title} onClose={close} footer={<button type="button" className="btn ghost" onClick={close}><Bi k="btn.cancel" /></button>}>
        <StepUpPanel state={stage.state} done={() => void perform()} />
        {error && <p className="err" role="alert">{error}</p>}
      </Dialog>
    );
  }

  return (
    <Dialog
      title={title} onClose={close}
      footer={<>
        <button type="button" className="btn ghost" onClick={close}><Bi k="btn.cancel" /></button>
        <button type="submit" form="lib-revoke" className="btn danger" disabled={busy}><Bi k="zt.cut" /></button>
      </>}
    >
      <form id="lib-revoke" className="stack" onSubmit={(e) => { e.preventDefault(); void start(); }}>
        <dl className="kv">
          <dt><Bi k="ses.user" /></dt><dd>{person.name ? `${person.name} (${person.email})` : person.email}</dd>
          <dt><Bi k="ses.scope" /></dt><dd><Bi k="ses.scopeAll" /></dd>
        </dl>
        <Field label={<Bi k="ses.reason" />} required hint={<Bi k="ses.reasonHint" />} count={`${reason.length}/500`}>
          <textarea className="textarea" rows={3} value={reason} onChange={(e) => setReason(e.target.value)} maxLength={500} />
        </Field>
        {error && <p className="err" role="alert">{error}</p>}
      </form>
    </Dialog>
  );
}
