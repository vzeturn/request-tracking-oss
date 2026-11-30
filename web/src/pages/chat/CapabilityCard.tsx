import { Link } from 'react-router-dom';
import type { ChatCapability } from '../../api';
import { Bi } from '../../i18n/Bi';
import { both, t, tVi } from '../../i18n';

/**
 * A capability request the owner asked for in the chat (RT-0581): filed (approved by the existing grant policy, or by
 * the owner's own click), already covered by an open request, or waiting for the owner because it widens access or is
 * destructive. Every grant is marked "Gỡ chặn" and can be rejected or cancelled on its request page.
 */
export function CapabilityCard({ capability, busy, onConfirm, onCancel }: {
  capability: ChatCapability; busy: boolean; onConfirm: () => void; onCancel: () => void;
}) {
  const items = (
    <ul className="chat-cap-list">{capability.missing.map((item, i) => <li key={i}>{item}</li>)}</ul>
  );
  const blocked = capability.blocked_request_id && capability.blocked_code
    ? <><Bi k="cap.blocking" /><Link to={`/r/${capability.blocked_request_id}`}>{capability.blocked_code}</Link></>
    : null;

  if (capability.state === 'pending') {
    return (
      <section className="voice-confirm chat-cap-warn" aria-label={both('cap.approveRegion')}>
        <h3><Bi k="cap.approveTitle" ai /></h3>
        {items}
        <p className="small" role="note">
          <strong><Bi k="cap.risky" /></strong>{capability.risk_reason ? ` (${capability.risk_reason})` : ''}.
          {' '}<Bi k="cap.riskyText" />
        </p>
        {blocked && <p className="muted small"><Bi k="cap.project" vars={{ p: capability.project_id }} />{blocked}</p>}
        <div className="voice-actions">
          <button type="button" className="btn primary" disabled={busy} onClick={onConfirm}><Bi k={busy ? 'chat.creating' : 'cap.approve'} /></button>
          <button type="button" className="btn ghost" disabled={busy} onClick={onCancel}><Bi k="cap.skip" /></button>
        </div>
      </section>
    );
  }

  if ((capability.state === 'filed' || capability.state === 'duplicate') && capability.request_id && capability.code) {
    const link = <Link to={`/r/${capability.request_id}`}>{capability.code}</Link>;
    const approved = capability.status === 'approved';
    const where = capability.status
      ? <Bi k="cap.inState" vars={{ s: t(`status.${capability.status}`) }} viVars={{ s: tVi(`status.${capability.status}`) }} />
      : <Bi k="cap.noState" />;
    return (
      <section className="voice-confirm chat-cap" role="status" aria-label={both('cap.region')}>
        <h3>
          {capability.state === 'filed'
            ? <><Bi k="cap.filed" /> {link} · <Bi k="cap.unblock" /> · {!approved ? <><Bi k="cap.notApproved" /> {where}</> : <Bi k={capability.risky ? 'cap.youApproved' : 'cap.policy'} />}</>
            : <><Bi k="cap.exists" /> {link} <Bi k="cap.existsTail" /> · <Bi k="cap.unblock" /></>}
        </h3>
        {items}
        <p className="muted small">
          <Bi k="cap.project" vars={{ p: capability.project_id }} />{blocked}. <Bi k="cap.declineHint" />
        </p>
      </section>
    );
  }
  return null;
}
