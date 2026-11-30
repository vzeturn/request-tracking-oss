import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { api, type SyncDevice } from '../api';
import { Dialog, Failed, Field, Loading, ago, day, dayTime, errorText, useToast } from '../components/ui';
import { Bi } from '../i18n/Bi';
import { both, type Key } from '../i18n';

const STATUS: Record<SyncDevice['status'], { label: Key; tone: string }> = {
  pending: { label: 'mach.pending', tone: 'doing' },
  approved: { label: 'mach.approved', tone: 'done' },
  revoked: { label: 'mach.revoked', tone: '' },
  rejected: { label: 'mach.rejected', tone: '' },
  expired: { label: 'mach.expired', tone: '' },
};

type Pending = { device: SyncDevice; action: 'approve' | 'reject' | 'revoke' };
const CONFIRM: Record<Pending['action'], { title: Key; button: Key; text: Key }> = {
  approve: {
    title: 'mach.approveTitle', button: 'mach.approve',
    text: 'mach.approveText',
  },
  reject: { title: 'mach.rejectTitle', button: 'mach.reject', text: 'mach.rejectText' },
  revoke: {
    title: 'mach.revokeTitle', button: 'mach.revoke',
    text: 'mach.revokeText',
  },
};

function AddMachine({ close }: { close: () => void }) {
  const toast = useToast();
  const made = useQuery({ queryKey: ['enrol-code'], queryFn: api.enrolCode, staleTime: Infinity, gcTime: 0, retry: false });
  const copy = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      toast('Đã chép lệnh.');
    } catch (error) { toast(errorText(error), true); }
  };
  return (
    <Dialog title={<Bi k="mach.add" />} onClose={close} footer={<button type="button" className="btn ghost" onClick={close}><Bi k="btn.close" /></button>}>
      {made.isPending ? <Loading lines={2} /> : made.error ? <Failed error={made.error} retry={() => void made.refetch()} /> : (
        <div className="stack">
          <p><Bi k="mach.runCmd" /> <span className="num">{dayTime(made.data.expires_at)}</span> <Bi k="mach.showOnce" /></p>
          <Field label={<Bi k="mach.enrolCode" />}><input className="input num" readOnly value={made.data.code} onFocus={(e) => e.target.select()} /></Field>
          <Field label={<Bi k="mach.installCmd" />}>
            <input className="input num link-box" readOnly value={made.data.command} onFocus={(e) => e.target.select()} aria-label={both('mach.installNew')} />
          </Field>
          <div className="row"><button type="button" className="btn" onClick={() => void copy(made.data.command)}><Bi k="mach.copyCmd" /></button></div>
          <p className="hint"><Bi k="mach.afterRun" /></p>
        </div>
      )}
    </Dialog>
  );
}

function ConfirmDecision({ pending, close }: { pending: Pending; close: () => void }) {
  const toast = useToast();
  const queryClient = useQueryClient();
  const [busy, setBusy] = useState(false);
  const copy = CONFIRM[pending.action];
  const run = async () => {
    setBusy(true);
    try {
      const result = await api.decideMachine(pending.device.id, pending.action);
      void queryClient.invalidateQueries({ queryKey: ['sync-devices'] });
      toast(result.outcome);
      close();
    } catch (error) { toast(errorText(error), true); } finally { setBusy(false); }
  };
  return (
    <Dialog title={<><Bi k={copy.title} />: {pending.device.name}</>} onClose={close} footer={(
      <>
        <button type="button" className="btn ghost" onClick={close}><Bi k="btn.cancel" /></button>
        <button type="button" className={`btn ${pending.action === 'approve' ? 'primary' : 'danger'}`} disabled={busy} onClick={() => void run()}><Bi k={copy.button} /></button>
      </>
    )}>
      <p><Bi k={copy.text} /></p>
      <p className="mt-3"><Bi k="nav.machines" /> <b>{pending.device.hostname}</b> · {pending.device.arch} <Bi k="mach.fingerprint" /> <span className="num"><b>{pending.device.fingerprint}</b></span></p>
    </Dialog>
  );
}

export function Machines() {
  const toast = useToast();
  const queryClient = useQueryClient();
  const devices = useQuery({ queryKey: ['sync-devices'], queryFn: api.machines });
  const [adding, setAdding] = useState(false);
  const [pending, setPending] = useState<Pending | null>(null);
  const [clearing, setClearing] = useState(false);
  const clearRecovery = async () => {
    try {
      await api.clearRecovery();
      void queryClient.invalidateQueries({ queryKey: ['sync-devices'] });
      toast('Đã xóa khóa khôi phục. Chạy "hubsync recovery init" trên một máy đã duyệt để đặt khóa mới.');
      setClearing(false);
    } catch (error) { toast(errorText(error), true); }
  };
  const view = devices.data;
  return (
    <div className="page">
      <header className="page-head list-head">
        <h1><Bi k="nav.machines" /></h1>
        <p><Bi k="mach.lead" /></p>
      </header>

      {view && (view.rekey_needed || !view.recovery_set) && (
        <div className="banner warn">
          {!view.recovery_set && <p><b><Bi k="mach.noRecovery" /></b> <Bi k="mach.run" /> <span className="num">hubsync recovery init</span> <Bi k="mach.runRecovery" /></p>}
          {view.rekey_needed && <p><b><Bi k="mach.listChanged" /></b> <Bi k="mach.reseal" /></p>}
        </div>
      )}

      <section className="card">
        <div className="card-head">
          <div><h2><Bi k="mach.list" /> <span className="count-chip num">{view?.devices.filter((d) => d.status === 'approved').length ?? '—'}</span></h2>
            <p className="hint"><Bi k="mach.latest" /> <span className="num">{view?.latest_version ?? '—'}</span>{view?.recovery_set && <> <Bi k="mach.hasRecovery" /></>}</p></div>
          <button type="button" className="btn sm" onClick={() => setAdding(true)}><Bi k="mach.add" /></button>
        </div>
        {devices.isPending ? <div className="card-body"><Loading lines={3} /></div> : devices.error ? <div className="card-body"><Failed error={devices.error} retry={() => void devices.refetch()} /></div>
          : view!.devices.length === 0 ? <div className="card-body"><p className="hint"><Bi k="mach.none" /></p></div> : (
            <div className="rows">
              {view!.devices.map((d) => (
                <div className="dr" key={d.id}>
                  <div className="m">
                    <div className="t">{d.name}</div>
                    <div className="sub">
                      {d.hostname} · {d.arch}{d.os_version ? ` · macOS ${d.os_version}` : ''} · <span className="num">{d.fingerprint}</span>
                    </div>
                    <div className="sub">
                      ghi danh <span className="num">{day(d.created_at)}</span>
                      {d.last_seen_at ? ` · gặp ${ago(d.last_seen_at)}` : ''}
                      {d.last_sealed ? ` · niêm phong bản ${d.last_sealed}` : ''}
                      {d.last_fetched ? ` · tải bản ${d.last_fetched}` : ''}
                    </div>
                  </div>
                  <div className="act">
                    <span className={`pill ${STATUS[d.status].tone}`}><Bi k={STATUS[d.status].label} /></span>
                    {d.status === 'pending' && <button type="button" className="btn sm" onClick={() => setPending({ device: d, action: 'approve' })}><Bi k="mach.approve" /></button>}
                    {d.status === 'pending' && <button type="button" className="btn ghost sm" onClick={() => setPending({ device: d, action: 'reject' })}><Bi k="mach.reject" /></button>}
                    {d.status === 'approved' && <button type="button" className="btn ghost sm" onClick={() => setPending({ device: d, action: 'revoke' })}><Bi k="mach.revoke" /></button>}
                  </div>
                </div>
              ))}
            </div>
          )}
      </section>

      {view?.recovery_set && (
        <section className="card">
          <div className="card-head"><div><h2><Bi k="mach.recovery" /></h2><p className="hint"><Bi k="mach.clearHint" /></p></div>
            <button type="button" className="btn ghost sm" onClick={() => setClearing(true)}><Bi k="mach.clear" /></button></div>
        </section>
      )}

      {adding && <AddMachine close={() => { setAdding(false); void queryClient.invalidateQueries({ queryKey: ['sync-devices'] }); }} />}
      {pending && <ConfirmDecision pending={pending} close={() => setPending(null)} />}
      {clearing && (
        <Dialog title={<Bi k="mach.clear" />} onClose={() => setClearing(false)} footer={(
          <>
            <button type="button" className="btn ghost" onClick={() => setClearing(false)}><Bi k="btn.cancel" /></button>
            <button type="button" className="btn danger" onClick={() => void clearRecovery()}><Bi k="btn.delete" /></button>
          </>
        )}>
          <p><Bi k="mach.clearText" /> <span className="num">hubsync recovery init</span>.</p>
        </Dialog>
      )}
    </div>
  );
}
