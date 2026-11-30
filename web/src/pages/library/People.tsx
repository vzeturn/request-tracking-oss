import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { ApiError, api, type AccessPeople, type AccessPerson, type StepUpState, type TrustLink } from '../../api';
import { Dialog, Failed, Loading, ago, dayTime, errorText, useToast } from '../../components/ui';
import { RevokeDialog } from './Sessions';
import { StepUpPanel } from './StepUp';
import { Bi } from '../../i18n/Bi';
import { both, isKey, tVi, type Key } from '../../i18n';

/**
 * Zero-trust accounts (RT-0228, ADR 0040): no console passwords and no app MFA. An organisation admin hands a person a
 * trust link (RT-0255): a one-time hub device link; opening it gives the device a hub session and the consoles sign in through the hub. The card lists
 * the organisation's people (the owner sees every organisation) with their consoles, last sign-in, live sessions per
 * device, and "Cắt phiên".
 */

const METHOD: Record<string, Key> = {
  onetimepin: 'zt.m.onetimepin', otp: 'zt.m.otp', hwk: 'zt.m.hwk', swk: 'zt.m.swk', mfa: 'zt.m.mfa', pwd: 'zt.m.pwd',
};
const region = (() => {
  try { return new Intl.DisplayNames(['vi'], { type: 'region' }); } catch { return null; }
})();
const countryName = (code: string): string => (code ? region?.of(code.toUpperCase()) ?? code : '—');

export function PeopleCard({ owner, title = 'zt.title' }: { owner: boolean; title?: Key }) {
  const people = useQuery({ queryKey: ['library', 'people'], queryFn: api.libraryPeople });
  const [trust, setTrust] = useState<AccessPerson | 'all' | null>(null);
  const [detail, setDetail] = useState<AccessPerson | null>(null);
  const [cut, setCut] = useState<AccessPerson | null>(null);
  return (
    <section className="card">
      <div className="card-head zt-head">
        <h2><Bi k={title} /></h2>
        {people.data && <button type="button" className="btn sm" onClick={() => setTrust('all')}><Bi k="zt.getLink" /></button>}
      </div>
      <div className="card-body stack-s">
        <p className="hint">
          <Bi k="zt.lead" /> <Bi k={owner ? 'zt.seeAll' : 'zt.seeOrg'} />
        </p>
        {people.data && !people.data.configured && (
          <p className="hint"><Bi k="zt.noAccess" /></p>
        )}
      </div>
      {people.isPending ? <div className="card-body"><Loading lines={2} /></div> : people.error ? (
        <div className="card-body"><Failed error={people.error} retry={() => void people.refetch()} /></div>
      ) : people.data.people.length === 0 ? <div className="card-body"><p className="hint"><Bi k="zt.none" /></p></div> : (
        <div className="rows">
          {people.data.people.map((p) => (
            <div className="dr" key={p.email}>
              <div className="m">
                <div className="t">{p.name || p.email}</div>
                <div className="sub">
                  {p.email}{owner ? ` · ${p.org_name}` : ''} · {people.data.configured ? (p.last_login ? <Bi k="zt.lastIn" vars={{ ago: ago(p.last_login) }} /> : <Bi k="zt.neverIn" />) : '—'}
                  {p.consoles.length > 0 ? <> · <Bi k="zt.nConsoles" vars={{ n: p.consoles.length }} /></> : null}
                </div>
              </div>
              <div className="act">
                {people.data.configured && <span className={`pill ${p.enrolled ? 'done' : ''}`}><Bi k={p.enrolled ? 'zt.trusted' : 'zt.notActive'} /></span>}
                <button type="button" className="btn ghost sm" onClick={() => setTrust(p)} aria-label={both('zt.linkFor', { email: p.email })}>Link</button>
                {people.data.configured && (
                  <button type="button" className="btn ghost sm" onClick={() => setDetail(p)} aria-label={both('zt.devicesOf', { email: p.email })}><Bi k="zt.devices" /></button>
                )}
                <button type="button" className="btn ghost sm" onClick={() => setCut(p)} aria-label={both('zt.cutOf', { email: p.email })}><Bi k="zt.cut" /></button>
              </div>
            </div>
          ))}
        </div>
      )}
      {trust && people.data && <TrustDialog data={people.data} person={trust === 'all' ? null : trust} close={() => setTrust(null)} />}
      {detail && <PersonDialog person={detail} close={() => setDetail(null)} cut={() => { setCut(detail); setDetail(null); }} />}
      {cut && <RevokeDialog person={cut} close={() => setCut(null)} />}
    </section>
  );
}

export function CopyLine({ label, value }: { label: Key | string; value: string }) {
  const toast = useToast();
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(value);
      toast(`Đã chép ${(isKey(label) ? tVi(label) : label).toLowerCase()}.`);
    } catch (error) { toast(`Không sao chép được: ${errorText(error)}. Hãy chọn và chép tay.`, true); }
  };
  return (
    <div className="zt-copy">
      <div className="zt-copy-label small">{isKey(label) ? <Bi k={label} /> : label}</div>
      <div className="row">
        <input className="input num zt-copy-value" readOnly value={value} aria-label={isKey(label) ? both(label) : label} onFocus={(e) => e.currentTarget.select()} />
        <button type="button" className="btn sm" onClick={() => void copy()}><Bi k="btn.copy" /></button>
      </div>
    </div>
  );
}

type TrustStage = { kind: 'idle' } | { kind: 'stepup'; state: StepUpState } | { kind: 'done'; link: TrustLink };

function TrustDialog({ data, person, close }: { data: AccessPeople; person: AccessPerson | null; close: () => void }) {
  const consoles = person ? person.consoles : uniqueConsoles(data.people);
  const [stage, setStage] = useState<TrustStage>({ kind: 'idle' });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const perform = async () => {
    if (!person) return;
    setBusy(true);
    setError('');
    try {
      setStage({ kind: 'done', link: await api.libraryTrustLink(person.email) });
    } catch (e) {
      if (e instanceof ApiError && e.code === 'STEP_UP') {
        try { setStage({ kind: 'stepup', state: await api.stepUp() }); } catch (inner) { setError(errorText(inner)); }
      } else setError(errorText(e));
    } finally { setBusy(false); }
  };

  const shown = stage.kind === 'done' ? stage.link.consoles : consoles;
  return (
    <Dialog title={person ? <><Bi k="zt.link" /> · {person.name || person.email}</> : <Bi k="zt.link" />} onClose={close}
      footer={<>
        <button type="button" className="btn ghost" onClick={close}><Bi k="btn.close" /></button>
        {person && stage.kind === 'idle' && <button type="button" className="btn primary" disabled={busy} onClick={() => void perform()}><Bi k="zt.makeLink" /></button>}
      </>}>
      <div className="stack">
        {stage.kind === 'stepup' ? <StepUpPanel state={stage.state} done={() => void perform()} /> : (
          <ol className="zt-steps">
            <li>{person ? <Bi k="zt.step1" vars={{ email: person.email }} /> : <Bi k="zt.step1All" />}</li>
            <li><Bi k="zt.step2" /></li>
            <li><Bi k="zt.step3" /></li>
          </ol>
        )}
        {stage.kind === 'done' && <>
          <CopyLine label="zt.oneTime" value={stage.link.url} />
          <p className="hint"><Bi k="zt.linkNote" vars={{ h: stage.link.expires_hours, id: stage.link.audit_id }} /></p>
        </>}
        {shown.map((c) => <CopyLine key={c.url} label={c.name} value={c.url} />)}
        {person && data.configured && shown.length === 0 && (
          <div className="banner warn"><h3><Bi k="zt.noConsole" /></h3><p><Bi k="zt.noConsoleBody" /></p></div>
        )}
        {error && <p className="err" role="alert">{error}</p>}
        <p className="hint"><Bi k="zt.secret" /></p>
      </div>
    </Dialog>
  );
}

function uniqueConsoles(people: AccessPerson[]) {
  const seen = new Map<string, { name: string; url: string }>();
  for (const p of people) for (const c of p.consoles) if (!seen.has(c.url)) seen.set(c.url, c);
  return [...seen.values()];
}

function PersonDialog({ person, close, cut }: { person: AccessPerson; close: () => void; cut: () => void }) {
  const detail = useQuery({ queryKey: ['library', 'person', person.email], queryFn: () => api.libraryPerson(person.email), retry: false });
  return (
    <Dialog title={<><Bi k="zt.devSessions" /> · {person.name || person.email}</>} onClose={close}
      footer={<>
        <button type="button" className="btn ghost" onClick={close}><Bi k="btn.close" /></button>
        <button type="button" className="btn danger" onClick={cut}><Bi k="zt.cut" /></button>
      </>}>
      {detail.isPending ? <Loading lines={4} /> : detail.error ? <Failed error={detail.error} retry={() => void detail.refetch()} /> : (
        <div className="stack">
          <dl className="kv">
            <dt>E-mail</dt><dd>{detail.data.email}</dd>
            <dt><Bi k="zt.status" /></dt><dd><Bi k={detail.data.enrolled ? 'zt.enrolled' : 'zt.neverActive'} /></dd>
            <dt><Bi k="zt.lastLogin" /></dt><dd className="num">{detail.data.last_login ? dayTime(detail.data.last_login) : '—'}</dd>
            {detail.data.last_seen && <>
              <dt><Bi k="zt.lastDevice" /></dt>
              <dd>
                {countryName(detail.data.last_seen.country)} · <span className="num">{detail.data.last_seen.ip || <Bi k="zt.noIp" />}</span>
                {' · '}{detail.data.last_seen.methods.length ? detail.data.last_seen.methods.map((m, i) => <span key={m}>{i > 0 && ', '}{METHOD[m] ? <Bi k={METHOD[m]!} /> : m}</span>) : <Bi k="zt.noMethod" />}
                {detail.data.last_seen.warp ? <> · <Bi k="zt.warp" /></> : null}
              </dd>
            </>}
            <dt><Bi k="lib.console" /></dt><dd>{detail.data.consoles.length ? detail.data.consoles.map((c) => c.name).join(', ') : <Bi k="zt.notGranted" />}</dd>
          </dl>
          <div className="stack-s">
            <h3 className="zt-sub"><Bi k="zt.open" vars={{ n: detail.data.sessions.length }} /></h3>
            {detail.data.sessions.length === 0 ? <p className="hint"><Bi k="zt.noOpen" /></p> : (
              <div className="rows">
                {detail.data.sessions.map((s, i) => (
                  <div className="dr" key={`${s.hostname}-${s.issued_at}-${i}`}>
                    <div className="m">
                      <div className="t">{s.console || s.hostname}</div>
                      <div className="sub">{s.hostname} · <Bi k="zt.sessionTimes" vars={{ from: dayTime(s.issued_at), to: dayTime(s.expires_at) }} /></div>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
          {detail.data.failed_logins.length > 0 && (
            <div className="stack-s">
              <h3 className="zt-sub"><Bi k="zt.failed" vars={{ n: detail.data.failed_logins.length }} /></h3>
              <ul className="zt-list small">
                {detail.data.failed_logins.map((f, i) => <li key={`${f.at}-${i}`}><span className="num">{dayTime(f.at)}</span>{f.console ? ` · ${f.console}` : ''}</li>)}
              </ul>
            </div>
          )}
          <p className="hint"><Bi k="zt.noBio" /></p>
          <p className="hint"><Bi k="zt.lost" /></p>
        </div>
      )}
    </Dialog>
  );
}
