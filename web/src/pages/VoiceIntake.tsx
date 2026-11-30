import { useMutation, useQuery } from '@tanstack/react-query';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { FIELD_LABELS, type Priority, type RequestType } from '@shared';
import { api, type IntakeMessage, type IntakeResult } from '../api';
import { errorText } from '../components/ui';
import { speak, stopSpeaking } from '../speech';
import { useVoice } from '../voice/useVoice';
import { MicPanel, type Busy } from '../voice/MicPanel';
import { ConfirmCard } from '../voice/ConfirmCard';
import '../voice.css';
import { Bi } from '../i18n/Bi';
import { both, t } from '../i18n';

/** Disclosure required by RT-0270 (acceptance item 8): the assistant is an AI and where the voice goes; audio is never stored. */
const READ_KEY = 'rt-voice-read';
const EXTRA: Array<keyof typeof FIELD_LABELS> = [
  'business_reason', 'current_behavior', 'expected_behavior', 'steps_to_reproduce', 'acceptance_criteria', 'location', 'environment', 'affected_scope',
];

function loadRead(): boolean {
  try { return window.localStorage.getItem(READ_KEY) === '1'; } catch { return false; }
}
const typing = (target: EventTarget | null): boolean =>
  target instanceof HTMLElement && (target.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT', 'BUTTON'].includes(target.tagName));

/**
 * Talk (or type) to describe a request (RT-0270): the microphone is always there, listening shows the real level, a
 * clock and the words heard, and every turn gets an answer. When the assistant has enough, a confirmation card creates
 * the request right here.
 */
export function VoiceIntake() {
  const navigate = useNavigate();
  const projects = useQuery({ queryKey: ['projects'], queryFn: () => api.projects() });
  const voice = useVoice();
  const [messages, setMessages] = useState<IntakeMessage[]>([]);
  const [result, setResult] = useState<IntakeResult | null>(null);
  const [text, setText] = useState('');
  const [failure, setFailure] = useState('');
  const [read, setRead] = useState(loadRead);
  const [speaking, setSpeaking] = useState(false);
  const [confirmed, setConfirmed] = useState(true);
  const end = useRef<HTMLDivElement>(null);
  const listenRef = useRef<() => void>(() => undefined);

  const turn = useMutation({
    mutationFn: (history: IntakeMessage[]) => api.intake(history),
    onSuccess: (data, history) => {
      setFailure('');
      setResult(data);
      setConfirmed(true);
      setMessages([...history, { role: 'assistant', text: data.reply }]);
      // Hands-free: with read-aloud on, the microphone opens again when the answer has been read (unless it is done).
      if (read && speak(data.reply, () => { setSpeaking(false); if (!data.ready) listenRef.current(); })) setSpeaking(true);
    },
    onError: (error) => setFailure(errorText(error)),
  });

  const create = useMutation({
    mutationFn: (draft: Record<string, string | null>) => api.create({ ...draft, severity: draft.severity ?? '' }),
    onSuccess: (request) => navigate(`/r/${request.id}`),
    onError: (error) => setFailure(errorText(error)),
  });

  const send = useCallback((said: string) => {
    const clean = said.trim();
    if (!clean || turn.isPending) return;
    stopSpeaking();
    setSpeaking(false);
    setText('');
    const history: IntakeMessage[] = [...messages, { role: 'user', text: clean }];
    setMessages(history);
    turn.mutate(history);
  }, [messages, turn]);

  const listen = useCallback(() => {
    stopSpeaking();
    setSpeaking(false);
    setConfirmed(false);
    void voice.start(send);
  }, [voice, send]);
  listenRef.current = listen;

  useEffect(() => { end.current?.scrollIntoView({ behavior: 'smooth', block: 'end' }); }, [messages, turn.isPending, voice.heard, voice.phase, result]);
  useEffect(() => () => stopSpeaking(), []);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && voice.phase === 'listening') { e.preventDefault(); voice.cancel(); return; }
      if (e.code !== 'Space' || e.repeat || typing(e.target)) return;
      e.preventDefault();
      if (voice.phase === 'listening') voice.finish();
      else if (voice.phase === 'idle' && !turn.isPending && !create.isPending) listen();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [voice, turn.isPending, create.isPending, listen]);

  const retry = () => { if (messages.length) turn.mutate(messages); };
  const toggleRead = () => {
    const next = !read;
    setRead(next);
    if (!next) { stopSpeaking(); setSpeaking(false); }
    try { window.localStorage.setItem(READ_KEY, next ? '1' : '0'); } catch { /* the choice just is not remembered */ }
  };

  const draft = result?.draft;
  const projectName = projects.data?.find((p) => p.id === draft?.project_id)?.name;
  const hasDraft = !!draft && (draft.title || draft.description);
  const gaps = Object.values(result?.gaps ?? {});
  const busy: Busy = turn.isPending ? 'thinking' : speaking ? 'speaking' : 'none';
  const showConfirm = !!result?.ready && !!draft && confirmed && voice.phase === 'idle' && !turn.isPending;

  return (
    <div className="voice">
      <header className="voice-head">
        <div>
          <span className="eyebrow"><Bi k="voice.eyebrow" /></span>
          <h1><Bi k="voice.title" /></h1>
        </div>
        <div className="voice-tools">
          <button type="button" className={`btn sm${read ? ' brass' : ' ghost'}`} aria-pressed={read} onClick={toggleRead}><Bi k="voice.readAloud" /></button>
          <Link className="btn sm ghost" to="/new"><Bi k="chat.useForm" /></Link>
        </div>
      </header>

      <div className="voice-grid">
        <section className="voice-chat" aria-label={both('chat.region')}>
          <div className="voice-log" aria-live="polite">
            <p className="bubble bot"><Bi k="voice.greeting" /></p>
            {messages.map((m, i) => <p key={i} className={`bubble ${m.role === 'user' ? 'me' : 'bot'}`}>{m.text}</p>)}
            {voice.phase === 'listening' && <p className="bubble me live">{voice.heard || 'Đang nghe…'}</p>}
            {(turn.isPending || voice.phase === 'transcribing') && (
              <p className="bubble bot dots" aria-label={both(turn.isPending ? 'chat.typing' : 'voice.listening')}><i /><i /><i /></p>
            )}
            {showConfirm && (
              <ConfirmCard draft={draft} project={projectName} creating={create.isPending}
                onCreate={() => create.mutate(draft)} onMore={listen} onForm={() => navigate('/new', { state: { draft } })} />
            )}
            {failure && <p className="bubble err" role="alert">{failure} {messages.length > 0 && !create.isError && <button type="button" className="link" onClick={retry}><Bi k="btn.retry" /></button>}</p>}
            {voice.error && <p className="bubble err" role="alert">{voice.error}</p>}
            <div ref={end} />
          </div>
          <MicPanel voice={voice} busy={busy} onStart={listen} />
          <form className="voice-input" onSubmit={(e) => { e.preventDefault(); send(text); }}>
            <input className="input" value={text} onChange={(e) => setText(e.target.value)} disabled={turn.isPending || voice.phase !== 'idle'}
              placeholder={t('voice.typeHere')} aria-label={both('voice.input')} />
            <button type="submit" className="btn primary" disabled={!text.trim() || turn.isPending}><Bi k="btn.send" /></button>
          </form>
          <p className="muted small voice-notice"><Bi k="voice.notice" /></p>
        </section>

        <aside className="voice-draft" aria-label={both('chat.draft')}>
          <h2><Bi k="voice.draft" /></h2>
          {!hasDraft ? <p className="muted"><Bi k="voice.draftSoon" /></p> : (
            <>
              <dl>
                <div><dt><Bi k="wiz.project" /></dt><dd>{projectName ?? <em><Bi k="chat.unknown" /></em>}</dd></div>
                <div><dt><Bi k="chat.type" /></dt><dd>{draft.type ? <Bi k={`type.${draft.type as RequestType}`} /> : <em><Bi k="chat.unknown" /></em>}</dd></div>
                <div><dt><Bi k="wiz.priority" /></dt><dd><Bi k={`prio.${(draft.priority as Priority) || 'normal'}`} /></dd></div>
                <div><dt><Bi k="wiz.title" /></dt><dd>{draft.title || <em><Bi k="voice.notYet" /></em>}</dd></div>
                <div><dt><Bi k="wiz.desc" /></dt><dd>{draft.description || <em><Bi k="voice.notYet" /></em>}</dd></div>
                {EXTRA.filter((k) => draft[k]).map((k) => <div key={k}><dt>{FIELD_LABELS[k]}</dt><dd>{draft[k]}</dd></div>)}
              </dl>
              {gaps.length > 0 && <p className="voice-gaps small"><Bi k="chat.missing" /> {gaps.join(' ')}</p>}
              <button type="button" className="btn ghost" onClick={() => navigate('/new', { state: { draft } })}><Bi k="voice.openForm" /></button>
            </>
          )}
        </aside>
      </div>
    </div>
  );
}
