import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { api, type MyData, type PrivacyRequest } from '../api';
import type { Status } from '@shared';
import { Link } from 'react-router-dom';
import { Dialog, Failed, Field, Loading, StatusPill, dayTime, errorText, useToast } from '../components/ui';
import { Bi } from '../i18n/Bi';

const statusText = (status: string) => (status === 'open' || status === 'done' ? <Bi k={`pv.${status}`} /> : status);

function Summary({ data }: { data: MyData }) {
  return (
    <div className="stack">
      {data.user && (
        <p>
          <b>{data.user.name}</b> · {data.user.email} · <Bi k="pv.role" vars={{ r: data.user.role }} /> · <Bi k="pv.org" vars={{ o: data.user.org }} />
          {' '}· <Bi k="pv.created" /> <span className="num">{dayTime(data.user.created_at)}</span>
        </p>
      )}
      <div>
        <h3><Bi k="pv.requests" /> <span className="count-chip num">{data.requests.length}</span></h3>
        {data.requests.length === 0 ? <p className="hint"><Bi k="pv.none" /></p> : (
          <div className="rows">
            {data.requests.map((r) => (
              <div className="dr" key={r.code}>
                <div className="m"><div className="t">{r.code} · {r.title}</div><div className="sub"><StatusPill status={r.status as Status} /> · <span className="num">{dayTime(r.created_at)}</span></div></div>
              </div>
            ))}
          </div>
        )}
      </div>
      <div>
        <h3><Bi k="pv.comments" /> <span className="count-chip num">{data.comments.length}</span></h3>
        {data.comments_note && <p className="hint"><Bi k="pv.commentsNote" /></p>}
        {data.comments.length === 0 ? (data.comments_note ? null : <p className="hint"><Bi k="pv.none" /></p>) : (
          <div className="rows">
            {data.comments.map((c, i) => (
              <div className="dr" key={`${c.request_code}-${c.created_at}-${i}`}>
                <div className="m"><div className="t">{c.request_code}</div><div className="sub">{c.body.slice(0, 160)}</div><div className="sub num">{dayTime(c.created_at)}</div></div>
              </div>
            ))}
          </div>
        )}
      </div>
      <div>
        <h3><Bi k="pv.sessions" /> <span className="count-chip num">{data.sessions.length}</span></h3>
        {data.sessions.length === 0 ? <p className="hint"><Bi k="pv.noSessions" /></p> : (
          <div className="rows">
            {data.sessions.map((s, i) => (
              <div className="dr" key={`${s.created_at}-${i}`}>
                <div className="m"><div className="t">{s.label || <Bi k={s.kind === 'device' ? 'pv.device' : 'pv.login'} />}</div>
                  <div className="sub"><Bi k="pv.created" /> <span className="num">{dayTime(s.created_at)}</span> · <Bi k="pv.lastSeen" /> <span className="num">{dayTime(s.last_seen_at)}</span>{s.revoked_at && <> · <Bi k="pv.revoked" /></>}</div></div>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

function DeletionDialog({ close }: { close: () => void }) {
  const toast = useToast();
  const queryClient = useQueryClient();
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const submit = async () => {
    setBusy(true);
    try {
      await api.requestDeletion(note);
      void queryClient.invalidateQueries({ queryKey: ['my-data'] });
      toast('Đã ghi nhận yêu cầu xoá dữ liệu. Chúng tôi sẽ xử lý theo thời hạn luật định.');
      close();
    } catch (error) { toast(errorText(error), true); } finally { setBusy(false); }
  };
  return (
    <Dialog title={<Bi k="pv.deleteAsk" />} onClose={close} footer={(
      <>
        <button type="button" className="btn ghost" onClick={close}><Bi k="btn.cancel" /></button>
        <button type="button" className="btn danger" disabled={busy} onClick={() => void submit()}><Bi k="pv.deleteSend" /></button>
      </>
    )}>
      <p><Bi k="pv.deleteText" /></p>
      <Field label={<Bi k="pv.note" />}><textarea className="input" rows={3} maxLength={500} value={note} onChange={(e) => setNote(e.target.value)} /></Field>
    </Dialog>
  );
}

function Requests() {
  const toast = useToast();
  const queryClient = useQueryClient();
  const list = useQuery({ queryKey: ['privacy-requests'], queryFn: api.privacyRequests });
  const close = async (r: PrivacyRequest) => {
    try {
      await api.closePrivacyRequest(r.id, '');
      void queryClient.invalidateQueries({ queryKey: ['privacy-requests'] });
      toast('Đã đóng yêu cầu.');
    } catch (error) { toast(errorText(error), true); }
  };
  return (
    <section className="card">
      <div className="card-head"><h2><Bi k="pv.allTitle" /></h2></div>
      {list.isPending ? <div className="card-body"><Loading lines={2} /></div> : list.error ? <div className="card-body"><Failed error={list.error} retry={() => void list.refetch()} /></div>
        : list.data.length === 0 ? <div className="card-body"><p className="hint"><Bi k="pv.noRequests" /></p></div> : (
          <div className="rows">
            {list.data.map((r) => (
              <div className="dr" key={r.id}>
                <div className="m">
                  <div className="t">{r.user_email} · <Bi k={r.kind === 'deletion' ? 'pv.kindDelete' : 'pv.kindExport'} /></div>
                  <div className="sub"><span className="num">{dayTime(r.created_at)}</span>{r.closed_at ? <> · <Bi k="pv.closedAt" /> <span className="num">{dayTime(r.closed_at)}</span></> : ''}{r.note ? ` · ${r.note}` : ''}</div>
                </div>
                <div className="act">
                  <span className={`pill ${r.status === 'open' ? 'doing' : 'done'}`}>{statusText(r.status)}</span>
                  {r.kind === 'deletion' && r.status === 'open' && <button type="button" className="btn sm" onClick={() => void close(r)}><Bi k="btn.close" /></button>}
                </div>
              </div>
            ))}
          </div>
        )}
    </section>
  );
}

export function Privacy({ owner = false }: { owner?: boolean }) {
  const data = useQuery({ queryKey: ['my-data'], queryFn: api.myData });
  const [asking, setAsking] = useState(false);
  const openDeletion = data.data?.privacy_requests.find((r) => r.kind === 'deletion' && r.status === 'open');
  const lastDone = data.data?.privacy_requests.find((r) => r.kind === 'deletion' && r.status === 'done');
  return (
    <div className="page">
      <header className="page-head list-head">
        <h1><Bi k="pv.title" /></h1>
        <p><Bi k="pv.lead" /></p>
      </header>
      <section className="card">
        <div className="card-head">
          <h2><Bi k="pv.yours" /></h2>
          <a className="btn sm" href="/api/me/data/export" download><Bi k="pv.download" /></a>
        </div>
        <div className="card-body">
          {data.isPending ? <Loading lines={3} /> : data.error ? <Failed error={data.error} retry={() => void data.refetch()} /> : <Summary data={data.data} />}
        </div>
      </section>
      <section className="card">
        <div className="card-head"><h2><Bi k="pv.deleteTitle" /></h2></div>
        <div className="card-body stack">
          {openDeletion ? (
            <p><Bi k="pv.sentAt" /> <span className="num">{dayTime(openDeletion.created_at)}</span>: <b>{statusText(openDeletion.status)}</b>. <Bi k="pv.byLaw" /></p>
          ) : (
            <>
              {lastDone && <p className="hint"><Bi k="pv.lastDone" /> <span className="num">{dayTime(lastDone.closed_at)}</span>.</p>}
              <div className="row"><button type="button" className="btn danger" onClick={() => setAsking(true)}><Bi k="pv.deleteAsk" /></button></div>
            </>
          )}
        </div>
      </section>
      <p className="hint"><Bi k="pv.appHint" /> <Link className="link" to="/app"><Bi k="dev.title" /></Link>.</p>
      {owner && <Requests />}
      {asking && <DeletionDialog close={() => setAsking(false)} />}
    </div>
  );
}
