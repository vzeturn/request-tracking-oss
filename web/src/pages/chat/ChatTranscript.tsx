import { useQuery } from '@tanstack/react-query';
import { Link, useParams } from 'react-router-dom';
import { api, type ChatRequestRef } from '../../api';
import { errorText } from '../../components/ui';
import { RefStatus } from './RequestReview';
import '../../voice.css';
import '../../chat.css';
import { Bi } from '../../i18n/Bi';
import { both } from '../../i18n';

/** A stored chat conversation, read-only: for the person who had it and for the owner who approves its requests. */
export function ChatTranscript() {
  const id = Number(useParams().id);
  const session = useQuery({ queryKey: ['chat-session', id], queryFn: () => api.chatSession(id), enabled: Number.isInteger(id) && id > 0 });
  const data = session.data;
  // RT-1690: a conversation may have created several requests; an older server reports only the first one.
  const requests: ChatRequestRef[] = data?.requests
    ?? (data?.request_id ? [{ id: data.request_id, code: data.request_code ?? `#${data.request_id}`, title: '', status: '', project_id: '' }] : []);
  return (
    <div className="voice">
      <header className="voice-head">
        <div>
          <span className="eyebrow"><Bi k="chat.transcriptEyebrow" /></span>
          <h1><Bi k="chat.transcriptTitle" vars={{ id }} /></h1>
        </div>
      </header>
      <section className="voice-chat" aria-label={both('chat.transcript')}>
        {session.isPending && <p className="muted"><Bi k="ui.loading" />…</p>}
        {session.isError && <p className="bubble err" role="alert">{errorText(session.error)}</p>}
        {data && (
          <>
            <p className="muted small">{data.user_name} · {data.user_email} · {new Date(data.created_at).toLocaleString('vi-VN')}</p>
            {requests.length > 0 && (
              <nav className="chat-made-list" aria-label={both('chat.fromSession')}>
                <h2><Bi k="chat.fromSession" /> ({requests.length})</h2>
                <ul>
                  {requests.map((request) => (
                    <li key={request.id}>
                      <Link to={`/r/${request.id}`}><span className="chat-code">{request.code}</span>{request.title && ` ${request.title}`}</Link>
                      <RefStatus status={request.status} />
                    </li>
                  ))}
                </ul>
              </nav>
            )}
            <div className="voice-log chat-log-full">
              {data.messages.map((m, i) => <p key={i} className={`bubble ${m.role === 'user' ? 'me' : 'bot'}`}>{m.text}</p>)}
            </div>
          </>
        )}
      </section>
    </div>
  );
}
