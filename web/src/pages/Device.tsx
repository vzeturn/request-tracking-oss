import { useEffect, useState, useSyncExternalStore } from 'react';
import { api } from '../api';
import { Icon } from '../components/Icon';
import { Loading, errorText, useToast } from '../components/ui';
import { installState, onInstallChange, promptInstall } from '../install';
import { useMe } from '../App';
import { alertSoundOn, playAlertTone, setAlertSound } from '../components/alerts/alertSound';
import { PushError, disablePush, enablePush, pushState, type PushState } from '../push';
import { Bi } from '../i18n/Bi';


const pushErrorText = (error: unknown): string =>
  error instanceof PushError ? error.message
    : error instanceof DOMException ? `Trình duyệt không bật được thông báo (${error.name}). Thử lại sau, hoặc dùng trình duyệt khác.`
      : errorText(error);

/** Device notifications (RT-0366 L4): turn Web Push on or off for this browser and send oneself a test. */
export function PushCard() {
  const toast = useToast();
  const [state, setState] = useState<PushState | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let live = true;
    // A browser that throws while reporting its push state cannot be offered push: show it as unsupported.
    void pushState().catch(() => 'unsupported' as const).then((s) => { if (live) setState(s); });
    return () => { live = false; };
  }, []);
  const run = async (work: () => Promise<void>) => {
    setBusy(true);
    try { await work(); } catch (error) { toast(pushErrorText(error), true); } finally {
      setState(await pushState().catch(() => 'unsupported' as const));
      setBusy(false);
    }
  };
  const test = () => run(async () => {
    const result = await api.pushTest();
    toast(result.sent > 0 ? `Đã gửi thông báo thử tới ${result.sent} thiết bị.` : 'Chưa gửi được thông báo thử. Hãy tắt rồi bật lại thông báo.', result.sent === 0);
  });
  return (
    <section className="card">
      <div className="card-head"><h2><Bi k="dev.pushTitle" /></h2></div>
      <div className="card-body stack">
        {state === null ? <Loading lines={1} /> : (
          <>
            <p role="status"><Bi k={`push.${state}`} /></p>
            {state === 'ios-install' && <div className="row"><a className="btn primary" href="#install"><Bi k="dev.howInstall" /></a></div>}
            {(state === 'off' || state === 'on') && (
              <div className="row">
                {state === 'off'
                  ? <button type="button" className="btn primary" disabled={busy} onClick={() => void run(enablePush)}><Bi k="dev.on" /></button>
                  : <button type="button" className="btn" disabled={busy} onClick={() => void run(disablePush)}><Bi k="dev.off" /></button>}
                <button type="button" className="btn ghost" disabled={busy || state !== 'on'} onClick={() => void test()}><Bi k="dev.test" /></button>
              </div>
            )}
          </>
        )}
      </div>
    </section>
  );
}

/** Install card (RT-0366): a real button where the browser allows it, plain steps where it does not. */
function InstallCard() {
  const toast = useToast();
  const state = useSyncExternalStore(onInstallChange, installState);
  const [busy, setBusy] = useState(false);
  const install = async () => {
    setBusy(true);
    try {
      const outcome = await promptInstall();
      if (outcome === 'dismissed') toast('Bạn đã đóng hộp thoại cài đặt. Bấm "Cài ứng dụng" để thử lại hoặc dùng menu trình duyệt.');
      if (outcome === 'unavailable') toast('Trình duyệt chưa cho cài từ nút này. Hãy dùng menu trình duyệt.', true);
    } catch (error) { toast(`Không mở được hộp thoại cài đặt: ${errorText(error)}`, true); } finally { setBusy(false); }
  };
  return (
    <section className="card" id="install">
      <div className="card-head"><h2><Bi k="dev.install" /></h2></div>
      <div className="card-body stack">
        {state === 'installed' && <p role="status"><Bi k="dev.installed" /></p>}
        {state === 'prompt' && (
          <>
            <p><Bi k="dev.installWhy" /></p>
            <div className="row"><button type="button" className="btn primary" disabled={busy} onClick={() => void install()}><Bi k="dev.install" /></button></div>
          </>
        )}
        {state === 'ios' && (
          <>
            <ol className="stack">
              <li><Icon name="share" /> <Bi k="dev.iosShare" /></li>
              <li><Bi k="dev.iosAdd" /></li>
              <li><Bi k="dev.iosOpen" /></li>
            </ol>
            <p className="hint"><Bi k="dev.iosNeed" /></p>
          </>
        )}
        {state === 'unsupported' && <p><Bi k="dev.noInstall" /></p>}
        {state === 'manual' && (
          <>
            <p><Bi k="dev.manual" /></p>
            <ol className="stack">
              <li><Bi k="dev.menu" /></li>
              <li><Bi k="dev.menuInstall" /></li>
            </ol>
            <p className="hint"><Bi k="dev.ifInstalled" /></p>
          </>
        )}
      </div>
    </section>
  );
}

/** Owner only (RT-0866): a high-risk alert plays a short tone on this device unless it is switched off here. */
function AlertSoundCard() {
  const [on, setOn] = useState(alertSoundOn);
  const toggle = () => { setAlertSound(!on); setOn(!on); };
  return (
    <section className="card">
      <div className="card-head"><h2><Bi k="dev.tone" /></h2></div>
      <div className="card-body stack">
        <p role="status">{on
          ? <Bi k="dev.toneOn" />
          : <Bi k="dev.toneOff" />}</p>
        <div className="row">
          <button type="button" className={on ? 'btn' : 'btn primary'} onClick={toggle}><Bi k={on ? 'dev.toneDisable' : 'dev.toneEnable'} /></button>
          <button type="button" className="btn ghost" disabled={!on} onClick={playAlertTone}><Bi k="dev.listen" /></button>
        </div>
      </div>
    </section>
  );
}

export function Device() {
  const owner = useMe().user.role === 'owner';
  return (
    <div className="page">
      <header className="page-head list-head">
        <h1><Bi k="dev.title" /></h1>
        <p><Bi k="dev.lead" /></p>
      </header>
      <InstallCard />
      <PushCard />
      {owner && <AlertSoundCard />}
    </div>
  );
}
