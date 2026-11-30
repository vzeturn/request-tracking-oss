import { startAuthentication, startRegistration } from '@simplewebauthn/browser';
import { useState } from 'react';
import { api, type StepUpState } from '../../api';
import { Field, errorText } from '../../components/ui';
import { Bi } from '../../i18n/Bi';

/**
 * Step-up before a sensitive action (ADR 0039): passkey first, a 6-digit code to the user's own mailbox as fallback.
 * Calls `done` once this session has a fresh step-up.
 */
export function StepUpPanel({ state, done }: { state: StepUpState; done: (next: StepUpState) => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [sent, setSent] = useState(false);
  const [code, setCode] = useState('');

  const run = async (work: () => Promise<void>) => {
    setBusy(true);
    setError('');
    try { await work(); } catch (e) { setError(errorText(e)); } finally { setBusy(false); }
  };
  const passkey = () => run(async () => {
    const optionsJSON = await api.passkeyOptions();
    const response = await startAuthentication({ optionsJSON: optionsJSON as never });
    done(await api.passkeyVerify(response));
  });
  const send = () => run(async () => { await api.stepUpSendCode(); setSent(true); });
  const verify = () => run(async () => { done(await api.stepUpVerifyCode(code)); });

  return (
    <div className="stack-s" aria-live="polite">
      <div className="banner info">
        <h3><Bi k="su.title" /></h3>
        <p className="small"><Bi k="su.lead" /></p>
      </div>
      {state.passkeys > 0 && (
        <button type="button" className="btn primary" disabled={busy} onClick={() => void passkey()}><Bi k="su.passkey" /></button>
      )}
      {state.email_code ? (
        !sent ? (
          <button type="button" className={`btn${state.passkeys > 0 ? ' ghost' : ' primary'}`} disabled={busy} onClick={() => void send()}>
            <Bi k="su.sendCode" />
          </button>
        ) : (
          <form className="stack-s" onSubmit={(e) => { e.preventDefault(); void verify(); }}>
            <Field label={<Bi k="su.code" />} required hint={<Bi k="su.codeHint" />}>
              <input
                className="input num" inputMode="numeric" autoComplete="one-time-code" pattern="\d{6}" maxLength={6} value={code}
                onChange={(e) => setCode(e.target.value.replace(/\D/g, ''))} aria-describedby="stepup-error"
              />
            </Field>
            <div className="row">
              <button type="submit" className="btn primary" disabled={busy || code.length !== 6}><Bi k="su.verify" /></button>
              <button type="button" className="btn ghost sm" disabled={busy} onClick={() => void send()}><Bi k="su.resend" /></button>
            </div>
          </form>
        )
      ) : state.passkeys === 0 && <p className="hint"><Bi k="su.none" /></p>}
      {error && <p id="stepup-error" className="err" role="alert">{error}</p>}
    </div>
  );
}

/** Adds a passkey for the next step-ups; needs a fresh step-up itself, so it is offered right after one. */
export function AddPasskey({ onAdded }: { onAdded: (next: StepUpState) => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const add = async () => {
    setBusy(true);
    setError('');
    try {
      const optionsJSON = await api.passkeyRegisterOptions();
      const response = await startRegistration({ optionsJSON: optionsJSON as never });
      onAdded(await api.passkeyRegister(response, navigator.platform || 'Thiết bị này'));
    } catch (e) {
      setError(errorText(e));
    } finally { setBusy(false); }
  };
  return (
    <div className="stack-s">
      <button type="button" className="btn ghost sm" disabled={busy} onClick={() => void add()}><Bi k="su.add" /></button>
      <span className="hint"><Bi k="su.addHint" /></span>
      {error && <p className="err" role="alert">{error}</p>}
    </div>
  );
}
