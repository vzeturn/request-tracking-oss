import { useMutation, useQuery } from '@tanstack/react-query';
import { Fragment, useEffect, useRef, useState } from 'react';
import { Link, useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import { ApiError, api, type ChatAction, type ChatTurnResult, type IntakeMessage } from '../api';
import { useMe } from '../App';
import { errorText, useToast } from '../components/ui';
import { ClipButton, FileChips, useStagedFiles } from './chat/Attachments';
import { CapabilityCard } from './chat/CapabilityCard';
import { DraftCard } from './chat/DraftCard';
import { DriveCard, type ChatDrive } from './chat/DriveCard';
import { PendingCard } from './chat/PendingCard';
import { draftMessage, projectNote, type HandedDraft } from './chat/seed';
import '../voice.css';
import '../chat.css';
import { Bi } from '../i18n/Bi';
import { both, t } from '../i18n';

/** RT-0369: what the chat can and cannot do, said up front. */
/** RT-0581: the owner may also ask for what the hub's AI lacks; anything that widens access waits for their click. */

interface Done { id: number; code: string; text: 'chat.attached' | 'chat.commented' }
/**
 * RT-0579 (ADR 0088): a lookup answer of the chat. Typed here, not in api.ts, while the field is new: the server adds
 * `answer` to ChatTurnResult only on an answer turn.
 */
interface AnswerSource { id: string; kind: 'project' | 'request'; label: string; project_id?: string; request_id?: number }
interface ChatAnswer { confidence: 'high' | 'low'; sources: AnswerSource[] }
type TurnResult = ChatTurnResult & { answer?: ChatAnswer };
/** What the hint button sends: the assistant then drafts the request as in any other turn. */
const ASK_TEAM = 'Mình muốn tạo yêu cầu để đội kiểm tra việc này.';
/** A line of the conversation; a turn that brought files lists their names under the bubble, a Drive link its card. */
type Line = IntakeMessage & { files?: string[]; drive?: ChatDrive };

/** The assistant reads the names only, quietly, so it can mention them in the draft (RT-0472). */
const withFileNote = (text: string, names: string[]) => (names.length ? `${text}\n[Kèm tệp: ${names.join(', ')}]`.slice(0, 4000) : text);

/** Describe a request in a conversation (RT-0369): the assistant asks, the person confirms the draft, then it is filed. */
export function Chat() {
  const navigate = useNavigate();
  const me = useMe();
  const toast = useToast();
  const staged = useStagedFiles(me.upload.extensions, me.upload.max_bytes);
  const [told, setTold] = useState<File[]>([]);
  const projects = useQuery({ queryKey: ['projects'], queryFn: () => api.projects() });
  const location = useLocation();
  // RT-1690: /chat?project=<id> (an old /new?project= link) preselects the project; the first turn tells the assistant.
  const presetId = useSearchParams()[0].get('project');
  const preset = projects.data?.find((p) => p.id === presetId);
  // A draft handed over by the voice or documents page seeds the conversation once (RT-1690).
  const handed = useRef((location.state as { draft?: HandedDraft } | null)?.draft ?? null);
  const [sessionId, setSessionId] = useState<number | null>(null);
  const [messages, setMessages] = useState<Line[]>([]);
  const [result, setResult] = useState<TurnResult | null>(null);
  const [showCard, setShowCard] = useState(true);
  const [text, setText] = useState('');
  const [failure, setFailure] = useState<{ text: string; requestId?: number } | null>(null);
  const [done, setDone] = useState<Done | null>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const end = useRef<HTMLDivElement>(null);

  const fail = (error: unknown) => {
    const id = error instanceof ApiError ? Number(error.fields?.request_id) : NaN;
    setFailure({ text: errorText(error), requestId: Number.isInteger(id) && id > 0 ? id : undefined });
  };

  const turn = useMutation({
    mutationFn: (said: string): Promise<TurnResult> => api.chatTurn(sessionId, said),
    onSuccess: (data) => {
      setFailure(null);
      setSessionId(data.session_id);
      setResult(data);
      setShowCard(true);
      const drive = data.drive;
      setMessages((list) => [...list, { role: 'assistant', text: data.reply, ...(drive ? { drive } : {}) }]);
    },
    onError: fail,
  });

  const confirm = useMutation({
    mutationFn: async ({ action, files }: { action: ChatAction; files: File[] }) => {
      if (sessionId === null) throw new Error('Chưa có cuộc trò chuyện.');
      const target = result?.pending?.request_id;
      const ids = target ? await Promise.all(files.map(async (file) => (await api.upload(target, file, true)).id)) : [];
      const done = await api.chatConfirm(sessionId, action, ids);
      // A new request has no id until it is created: its files go up right after, as on the form.
      const failed: string[] = [];
      if (action === 'create_request') {
        for (const file of files) {
          try { await api.upload(done.request.id, file, false); } catch (error) { failed.push(`${file.name}: ${errorText(error)}`); }
        }
      }
      const driveError = done.drive_error;
      if (driveError) failed.push(driveError);
      return { ...done, failed };
    },
    onSuccess: ({ request, failed, capability }, { action }) => {
      setFailure(null);
      if (action === 'request_capability') { setResult((r) => (r ? { ...r, capability: capability ?? r.capability } : r)); return; }
      staged.clear();
      setTold([]);
      if (failed.length) toast(`Yêu cầu đã tạo nhưng chưa gửi được tệp: ${failed.join(' · ')}. Đính kèm lại trong yêu cầu.`, true);
      if (action === 'create_request') { navigate(`/r/${request.id}`); return; }
      setDone({ id: request.id, code: request.code, text: action === 'attach_own_request' ? 'chat.attached' : 'chat.commented' });
      setResult((r) => (r ? { ...r, pending: null } : r));
    },
    onError: fail,
  });

  const fresh = staged.files.filter((file) => !told.includes(file));
  const send = (typed: string) => {
    const clean = typed.trim();
    if ((!clean && fresh.length === 0) || turn.isPending) return;
    const names = fresh.map((file) => file.name);
    const shown = clean || (names.length === 1 ? 'Mình gửi kèm một tệp.' : `Mình gửi kèm ${names.length} tệp.`);
    setText('');
    setDone(null);
    setTold(staged.files);
    setMessages((list) => [...list, { role: 'user', text: shown, files: names.length ? names : undefined }]);
    const said = withFileNote(shown, names);
    turn.mutate(sessionId === null && preset ? `${said}\n${projectNote(preset.id, preset.name)}`.slice(0, 4000) : said);
  };

  const restart = () => {
    setSessionId(null); setMessages([]); setResult(null); setFailure(null); setDone(null); setText(''); staged.clear(); setTold([]);
    input.current?.focus();
  };

  useEffect(() => {
    const draft = handed.current;
    if (!draft || !projects.isFetched) return;
    handed.current = null;
    // A reload must not hand the same draft over again.
    navigate(`${location.pathname}${location.search}`, { replace: true, state: null });
    const nameOf = (id: string) => projects.data?.find((p) => p.id === id)?.name;
    send(draftMessage(draft.project_id ? draft : { ...draft, project_id: presetId ?? '' }, nameOf));
    // Runs once the project names are known; the ref keeps it to one hand-over.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projects.isFetched]);

  useEffect(() => { end.current?.scrollIntoView({ behavior: 'smooth', block: 'end' }); }, [messages, turn.isPending, result, done]);

  const draft = result?.draft ?? null;
  const projectName = projects.data?.find((p) => p.id === draft?.project_id)?.name;
  const gaps = Object.values(result?.gaps ?? {});
  const idle = !turn.isPending && !confirm.isPending;
  const showDraft = !!result?.ready && !!draft && showCard && idle && !result.pending;
  const pending = showCard && idle ? result?.pending ?? null : null;
  const capability = idle ? result?.capability ?? null : null;
  const showCapability = !!capability && (capability.state !== 'pending' || showCard);
  const answer = idle ? result?.answer ?? null : null;

  return (
    <div className="voice">
      <header className="voice-head">
        <div>
          <span className="eyebrow"><Bi k="chat.eyebrow" /></span>
          <h1><Bi k="chat.title" /></h1>
        </div>
        <div className="voice-tools">
          {sessionId !== null && <button type="button" className="btn sm ghost" onClick={restart}><Bi k="chat.restart" /></button>}
        </div>
      </header>

      <section className={`voice-chat${staged.dragging ? ' chat-drop' : ''}`} aria-label={both('chat.region')} {...staged.dropZone}>
        <div className="voice-log" aria-live="polite" aria-relevant="additions">
          <p className="bubble bot"><Bi k="chat.greeting" /></p>
          {preset && messages.length === 0 && <p className="muted small" role="status"><Bi k="chat.forProject" vars={{ name: preset.name }} /></p>}
          {messages.map((m, i) => (
            <Fragment key={i}>
              <p className={`bubble ${m.role === 'user' ? 'me' : 'bot'}`}>
                {m.text}
                {m.files && <span className="bubble-files">📎 {m.files.join(', ')}</span>}
              </p>
              {m.drive && <DriveCard drive={m.drive} />}
            </Fragment>
          ))}
          {turn.isPending && <p className="bubble bot dots" aria-label={both('chat.typing')}><i /><i /><i /></p>}
          {answer && (
            <div className="chat-done" aria-label={both('chat.sources')}>
              {answer.sources.length > 0 && (
                <>
                  <span className="muted small"><Bi k="chat.source" /></span>
                  {answer.sources.map((s) => (
                    <Link key={s.id} className="chip" to={s.kind === 'request' ? `/r/${s.request_id}` : `/?project=${encodeURIComponent(s.project_id ?? '')}`}>
                      {s.label}
                    </Link>
                  ))}
                </>
              )}
              {answer.confidence === 'low' && (
                <button type="button" className="btn sm" onClick={() => send(ASK_TEAM)}><Bi k="chat.askTeam" /></button>
              )}
            </div>
          )}
          {showDraft && draft && (
            <DraftCard draft={draft} project={projectName} creating={confirm.isPending}
              files={staged.files.length}
              onConfirm={() => confirm.mutate({ action: 'create_request', files: staged.files })}
              onMore={() => { setShowCard(false); input.current?.focus(); }} />
          )}
          {!showDraft && !pending && !capability && draft && gaps.length > 0 && messages.length > 0 && idle && !result?.refused && (
            <p className="muted small voice-gaps"><Bi k="chat.missing" /> {gaps.join(' ')}</p>
          )}
          {pending && (
            <PendingCard pending={pending} busy={confirm.isPending} files={staged.files}
              onConfirm={() => confirm.mutate({ action: pending.action, files: pending.action === 'attach_own_request' ? staged.files : [] })}
              onCancel={() => setShowCard(false)} />
          )}
          {showCapability && capability && (
            <CapabilityCard capability={capability} busy={confirm.isPending}
              onConfirm={() => confirm.mutate({ action: 'request_capability', files: [] })}
              onCancel={() => setShowCard(false)} />
          )}
          {done && (
            <p className="bubble bot chat-done" role="status"><Bi k={done.text} /> <Link to={`/r/${done.id}`}>{done.code}</Link>.</p>
          )}
          {failure && (
            <p className="bubble err" role="alert">
              {failure.text} {failure.requestId && <Link to={`/r/${failure.requestId}`}><Bi k="chat.openThat" /></Link>}
            </p>
          )}
          <div ref={end} />
        </div>
        <form className="voice-input chat-input" onSubmit={(e) => { e.preventDefault(); send(text); }}>
          <FileChips files={staged.files} onRemove={confirm.isPending ? undefined : (file) => { staged.remove(file); setTold((list) => list.filter((f) => f !== file)); }} label={both('chat.toAttach')} />
          <ClipButton extensions={me.upload.extensions} onPick={staged.add} disabled={confirm.isPending} />
          <textarea ref={input} className="input" rows={2} value={text} maxLength={4000} aria-label={both('chat.need')}
            placeholder={t('chat.placeholder')} disabled={turn.isPending}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(text); } }} />
          <button type="submit" className="btn primary" disabled={(!text.trim() && fresh.length === 0) || turn.isPending}><Bi k="btn.send" /></button>
        </form>
        {staged.problem && <p className="err small chat-file-problem" role="alert">{staged.problem}</p>}
        <p className="muted small voice-notice"><Bi k="chat.notice" />{me.user.role === 'owner' && <Bi k="chat.ownerNotice" />}</p>
      </section>
    </div>
  );
}
