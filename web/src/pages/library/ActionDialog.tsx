import { useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { ApiError, api, type AccountAction, type LibraryActionInput, type LibraryActionResult, type StepUpState } from '../../api';
import { Dialog, Field, errorText, useToast } from '../../components/ui';
import { AddPasskey, StepUpPanel } from './StepUp';
import { Bi } from '../../i18n/Bi';
import { both, type Key } from '../../i18n';

export const ACTION_TEXT: Record<AccountAction, { label: Key; confirm: Key }> = {
  create: { label: 'lact.create', confirm: 'lact.createConfirm' },
  reset_password: { label: 'lact.reset_password', confirm: 'lact.reset_password' },
  reset_mfa: { label: 'lact.reset_mfa', confirm: 'lact.reset_mfa' },
  reset_passkeys: { label: 'lact.reset_passkeys', confirm: 'lact.reset_passkeys' },
  unlock: { label: 'lact.unlock', confirm: 'lact.unlock' },
};

export interface ActionTarget {
  project: string; scope: 'platform' | 'tenant'; tenant_id?: string; tenant_name?: string;
  action: AccountAction; account_id?: string; account_label?: string;
}

type Stage = { kind: 'form' } | { kind: 'stepup'; state: StepUpState } | { kind: 'done'; result: LibraryActionResult; state: StepUpState | null };

/**
 * One sensitive account action: reason → step-up when needed → the project's answer. A temporary password is held in
 * this dialog's state only, shown once, and gone when the dialog closes.
 */
export function ActionDialog({ target, close }: { target: ActionTarget; close: () => void }) {
  const toast = useToast();
  const queryClient = useQueryClient();
  const [stage, setStage] = useState<Stage>({ kind: 'form' });
  const [reason, setReason] = useState('');
  const [login, setLogin] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [email, setEmail] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [fields, setFields] = useState<Record<string, string>>({});
  const [copied, setCopied] = useState(false);
  const text = ACTION_TEXT[target.action];
  const where = target.scope === 'platform' ? <Bi k="lact.platform" /> : <Bi k="lact.tenant" vars={{ name: target.tenant_name || target.tenant_id || '' }} />;

  const perform = async (state: StepUpState | null) => {
    setBusy(true);
    setError('');
    setFields({});
    const body: LibraryActionInput = {
      scope: target.scope, action: target.action, reason,
      ...(target.tenant_id ? { tenant_id: target.tenant_id } : {}), ...(target.account_id ? { account_id: target.account_id } : {}),
      ...(target.action === 'create' ? { login, display_name: displayName, email } : {}),
    };
    try {
      const result = await api.libraryAction(target.project, body);
      setStage({ kind: 'done', result, state });
      void queryClient.invalidateQueries({ queryKey: ['library'] });
      if (result.ok) void queryClient.invalidateQueries({ queryKey: ['library-accounts', target.project] });
    } catch (e) {
      if (e instanceof ApiError && e.code === 'STEP_UP') {
        try { setStage({ kind: 'stepup', state: await api.stepUp() }); } catch (inner) { setError(errorText(inner)); }
      } else {
        setError(errorText(e));
        if (e instanceof ApiError && e.fields) setFields(e.fields);
      }
    } finally { setBusy(false); }
  };

  const start = async () => {
    setBusy(true);
    setError('');
    try {
      const state = await api.stepUp();
      if (state.fresh) await perform(state);
      else setStage({ kind: 'stepup', state });
    } catch (e) { setError(errorText(e)); } finally { setBusy(false); }
  };

  const copy = async (value: string) => {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
    } catch (e) {
      toast(`Không sao chép được: ${errorText(e)}. Hãy chọn và chép tay.`, true);
    }
  };

  if (stage.kind === 'done') {
    const { result } = stage;
    return (
      <Dialog title={<Bi k={text.label} />} onClose={close} footer={<button type="button" className="btn primary" onClick={close}><Bi k="btn.close" /></button>}>
        {result.ok ? (
          <div className="stack">
            <div className="banner ok" role="status"><h3><Bi k="lact.done" /></h3><p>{where}{result.account_id ? <> · <Bi k="lact.account" vars={{ id: result.account_id }} /></> : null}.{result.sessions_revoked ? <> <Bi k="lact.sessionsOut" /></> : null}</p></div>
            {result.temp_password && (
              <div className="stack-s">
                <Field label={<Bi k="lact.tempPw" />} hint={result.must_change ? <Bi k="lact.mustChange" /> : undefined}>
                  <div className="row">
                    <input className="input num lib-secret" readOnly value={result.temp_password} aria-label={both('lact.tempPw')} onFocus={(e) => e.currentTarget.select()} />
                    <button type="button" className="btn sm" onClick={() => void copy(result.temp_password!)}><Bi k={copied ? 'lact.copied' : 'btn.copy'} /></button>
                  </div>
                </Field>
                <div className="banner warn"><h3><Bi k="lact.once" /></h3><p><Bi k="lact.onceBody" /></p></div>
              </div>
            )}
            {stage.state?.fresh && stage.state.passkeys === 0 && <AddPasskey onAdded={() => toast('Đã tạo khoá truy cập cho lần sau.')} />}
          </div>
        ) : result.code === 'UNSUPPORTED' ? (
          <div className="banner info" role="status"><h3><Bi k="lact.unsupported" /></h3><p><Bi k={target.scope === 'platform' ? 'lact.dimPlatform' : 'lact.dimTenant'} /></p></div>
        ) : (
          <div className="banner danger" role="alert"><h3><Bi k="lact.refused" /></h3><p><Bi k="lact.refusedBody" vars={{ code: result.code ?? '', id: result.audit_id }} /></p></div>
        )}
      </Dialog>
    );
  }

  if (stage.kind === 'stepup') {
    return (
      <Dialog title={<Bi k={text.label} />} onClose={close} footer={<button type="button" className="btn ghost" onClick={close}><Bi k="btn.cancel" /></button>}>
        <StepUpPanel state={stage.state} done={(state) => void perform(state)} />
        {error && <p className="err" role="alert">{error}</p>}
      </Dialog>
    );
  }

  return (
    <Dialog
      title={<Bi k={text.label} />} onClose={close}
      footer={<>
        <button type="button" className="btn ghost" onClick={close}><Bi k="btn.cancel" /></button>
        <button type="submit" form="lib-action" className={`btn ${target.action === 'reset_passkeys' ? 'danger' : 'primary'}`} disabled={busy}><Bi k={text.confirm} /></button>
      </>}
    >
      <form id="lib-action" className="stack" onSubmit={(e) => { e.preventDefault(); void start(); }}>
        <dl className="kv">
          <dt><Bi k="lact.scope" /></dt><dd>{where}</dd>
          {target.account_label && <><dt><Bi k="lact.accountLabel" /></dt><dd>{target.account_label}</dd></>}
        </dl>
        {target.action === 'create' && (
          <>
            <Field label={<Bi k="lact.login" />} required error={fields.login}>
              <input className="input" value={login} onChange={(e) => setLogin(e.target.value)} autoComplete="off" maxLength={100} />
            </Field>
            <Field label={<Bi k="lact.display" />} optional><input className="input" value={displayName} onChange={(e) => setDisplayName(e.target.value)} maxLength={100} /></Field>
            <Field label="E-mail" optional error={fields.email}>
              <input className="input" type="email" value={email} onChange={(e) => setEmail(e.target.value)} maxLength={200} />
            </Field>
          </>
        )}
        <Field label={<Bi k="lact.reason" />} required hint={<Bi k="lact.reasonHint" />} error={fields.reason} count={`${reason.length}/500`}>
          <textarea className="textarea" rows={3} value={reason} onChange={(e) => setReason(e.target.value)} maxLength={500} />
        </Field>
        {error && <p className="err" role="alert">{error}</p>}
      </form>
    </Dialog>
  );
}
