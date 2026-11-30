import { useQuery } from '@tanstack/react-query';
import { Link, useParams } from 'react-router-dom';
import { api } from '../../api';
import { errorText } from '../../components/ui';
import '../../voice.css';
import '../../chat.css';
import { Bi } from '../../i18n/Bi';
import { both } from '../../i18n';

/** A stored chat conversation, read-only: for the person who had it and for the owner who approves its request. */
export function ChatTranscript() {
  const id = Number(useParams().id);
  const session = useQuery({ queryKey: ['chat-session', id], queryFn: () => api.chatSession(id), enabled: Number.isInteger(id) && id > 0 });
  return (
    <div className="voice">
      <header className="voice-head">
        <div>
          <span className="eyebrow"><Bi k="chat.transcriptEyebrow" /></span>
          <h1><Bi k="chat.transcriptTitle" vars={{ id }} /></h1>
        </div>
        {session.data?.request_id && <Link className="btn sm ghost" to={`/r/${session.data.request_id}`}><Bi k="chat.open" vars={{ code: session.data.request_code ?? '' }} /></Link>}
      </header>
      <section className="voice-chat" aria-label={both('chat.transcript')}>
        {session.isPending && <p className="muted"><Bi k="ui.loading" />…</p>}
        {session.isError && <p className="bubble err" role="alert">{errorText(session.error)}</p>}
        {session.data && (
          <>
            <p className="muted small">{session.data.user_name} · {session.data.user_email} · {new Date(session.data.created_at).toLocaleString('vi-VN')}</p>
            <div className="voice-log chat-log-full">
              {session.data.messages.map((m, i) => <p key={i} className={`bubble ${m.role === 'user' ? 'me' : 'bot'}`}>{m.text}</p>)}
            </div>
          </>
        )}
      </section>
    </div>
  );
}
