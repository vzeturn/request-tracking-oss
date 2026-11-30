import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Fragment, useEffect, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { ApiError, api, type ChatAction, type ChatDraftView, type ChatRequestRef, type ChatTurnResult, type IntakeMessage } from '../api';
import { useMe } from '../App';
import { errorText, useToast } from '../components/ui';
import { useVoice } from '../voice/useVoice';
import { ClipButton, FileChips, useStagedFiles } from './chat/Attachments';
import { CapabilityCard } from './chat/CapabilityCard';
import { MicButton, MicStatus } from './chat/ComposerMic';
import { DriveCard, type ChatDrive } from './chat/DriveCard';
import { PendingCard } from './chat/PendingCard';
import { RequestsPanel } from './chat/RequestsPanel';
import { LEGACY_KEY, createdRefs, draftId, draftsAfterCreate, draftsOf, mergeRequests, panelItems, readyDrafts, requestId, splitTurnFiles } from './chat/items';
import { projectNote } from './chat/seed';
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
/**
 * A line of the conversation; a turn that brought files lists their names under the bubble, a Drive link its card, and
 * a confirm that created requests leaves a line linking to them (RT-1690).
 */
type Line = IntakeMessage & { files?: string[]; drive?: ChatDrive; made?: ChatRequestRef[] };
interface TurnInput { said: string; files: File[]; fresh: File[] }
interface ConfirmInput { action: ChatAction; files: File[]; draftKey?: string; all?: boolean }

/** Every staged file is named to the assistant, also one it cannot read, so it can mention them in the draft (RT-0472). */
const withFileNote = (text: string, names: string[]) => (names.length ? `${text}\\n[Kèm tệp: ${names.join(', ')}]`.slice(0, 4000) : text);
const onPhone = () => window.matchMedia('(max-width: 720px)').matches;

/**
 * Describe what you need in a conversation (RT-0369): type, speak or send files; the assistant asks, proposes one or
 * several drafts, and each is filed only when the person creates it (RT-1690). The conversation stays open afterwards.
 */
export function Chat() {
  const me = useMe();
  const toast = useToast();
  const queryClient = useQueryClient();
  const voice = useVoice();
  const staged = useStagedFiles(me.upload.extensions, me.upload.max_bytes);
  const [told, setTold] = useState<File[]>([]);
  const projects = useQuery({ queryKey: ['projects'], queryFn: () => api.projects() });
  // RT-1690: /chat?project=<id> (an old /new?project= link) preselects the project; the first turn tells the assistant.
  const presetId = useSearchParams()[0].get('project');
  const preset = projects.data?.find((p) => p.id === presetId);
  const [sessionId, setSessionId] = useState<number | null>(null);
  const [messages, setMessages] = useState<Line[]>([]);
  const [result, setResult] = useState<TurnResult | null>(null);
  const [drafts, setDrafts] = useState<ChatDraftView[]>([]);
  const [requests, setRequests] = useState<ChatRequestRef[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [panelOpen, setPanelOpen] = useState(false);
  const [showCard, setShowCard] = useState(true);
  const [text, setText] = useState('');
  const [landed, setLanded] = useState(false);
  const [failure, setFailure] = useState<{ text: string; requestId?: number } | null>(null);
  const [done, setDone] = useState<Done | null>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const end = useRef<HTMLDivElement>(null);

  const fail = (error: unknown) => {
    const id = error instanceof ApiError ? Number(error.fields?.request_id) : NaN;
    setFailure({ text: errorText(error), requestId: Number.isInteger(id) && id > 0 ? id : undefined });
  };

  const turn = useMutation({
    mutationFn: ({ said, files }: TurnInput): Promise<TurnResult> => api.chatTurn(sessionId, said, files),
    onSuccess: (data) => {
      setFailure(null);
      setSessionId(data.session_id);
      setResult(data);
      setShowCard(true);
      const next = draftsOf(data, drafts);
      const all = data.requests ? mergeRequests(requests, data.requests) : requests;
      setDrafts(next);
      setRequests(all);
      // A draft the assistant just proposed is shown at once; otherwise the selection stays where the person put it.
      const known = new Set(drafts.filter((view) => !view.request).map((view) => view.key));
      const added = next.find((view) => !view.request && !known.has(view.key));
      const items = panelItems(next, all);
      setSelectedId((current) => (added ? draftId(added.key)
        : items.some((item) => item.id === current) ? current
          : (items.find((item) => item.kind === 'draft') ?? items[0])?.id ?? null));
      if (readyDrafts(next).length > 0) setPanelOpen(true);
      const drive = data.drive;
      setMessages((list) => [...list, { role: 'assistant', text: data.reply, ...(drive ? { drive } : {}) }]);
    },
    onError: (error, { fresh }) => {
      // The turn did not arrive: its files count as not sent yet, so the next turn carries them again.
      setTold((list) => list.filter((file) => !fresh.includes(file)));
      fail(error);
    },
  });

  const confirm = useMutation({
    mutationFn: async ({ action, files, draftKey, all }: ConfirmInput) => {
      if (sessionId === null) throw new Error('Chưa có cuộc trò chuyện.');
      const target = result?.pending?.request_id;
      const ids = target ? await Promise.all(files.map(async (file) => (await api.upload(target, file, true)).id)) : [];
      const outcome = await api.chatConfirm(sessionId, action, {
        attachmentIds: ids,
        ...(draftKey !== undefined && draftKey !== LEGACY_KEY ? { draftKey } : {}),
        ...(all ? { all: true } : {}),
      });
      // A new request has no id until it is created: the staged files go up right after, to every request just created.
      const made = action === 'create_request' ? createdRefs(outcome) : [];
      const fileErrors: string[] = [];
      for (const request of made) {
        for (const file of files) {
          try { await api.upload(request.id, file, false); } catch (error) { fileErrors.push(`${request.code} · ${file.name}: ${errorText(error)}`); }
        }
      }
      if (outcome.drive_error) fileErrors.push(outcome.drive_error);
      return { outcome, made, fileErrors };
    },
    onSuccess: ({ outcome, made, fileErrors }, { action, draftKey }) => {
      setFailure(null);
      if (action === 'request_capability') { setResult((r) => (r ? { ...r, capability: outcome.capability ?? r.capability } : r)); return; }
      if (fileErrors.length) toast(`Yêu cầu đã tạo nhưng chưa gửi được tệp: ${fileErrors.join(' · ')}. Đính kèm lại trong yêu cầu.`, true);
      if (action !== 'create_request') {
        staged.clear();
        setTold([]);
        setDone({ id: outcome.request.id, code: outcome.request.code, text: action === 'attach_own_request' ? 'chat.attached' : 'chat.commented' });
        setResult((r) => (r ? { ...r, pending: null } : r));
        return;
      }
      // RT-1690: the conversation goes on. The created drafts become requests in the panel; the rest stay drafts.
      const next = draftsAfterCreate(drafts, outcome, draftKey);
      setDrafts(next);
      setRequests(mergeRequests(requests, made));
      setResult((r) => (r ? { ...r, draft: null, ready: false, gaps: {} } : r));
      // The staged files belong to the drafts of this conversation: they are kept while one is still to be created.
      if (!next.some((view) => !view.request)) { staged.clear(); setTold([]); }
      const reply = outcome.reply;
      if (made.length > 0) {
        toast(`Đã tạo ${made.map((request) => request.code).join(', ')}`);
        setSelectedId(requestId(made[made.length - 1]!.id));
        setMessages((list) => [...list, { role: 'assistant', text: '', made }, ...(reply ? [{ role: 'assistant' as const, text: reply }] : [])]);
        void queryClient.invalidateQueries({ queryKey: ['requests'] });
      } else if (reply) setMessages((list) => [...list, { role: 'assistant', text: reply }]);
      const notMade = outcome.failed ?? [];
      if (notMade.length > 0) setFailure({ text: `${both('chat.someFailed')} ${notMade.map((item) => item.error).join(' · ')}` });
    },
    onError: fail,
  });

  const busy = turn.isPending || confirm.isPending;
  const fresh = staged.files.filter((file) => !told.includes(file));
  const send = (typed: string) => {
    const clean = typed.trim();
    if ((!clean && fresh.length === 0) || busy) return;
    const names = fresh.map((file) => file.name);
    const shown = clean || (names.length === 1 ? 'Mình gửi kèm một tệp.' : `Mình gửi kèm ${names.length} tệp.`);
    setText('');
    setLanded(false);
    setDone(null);
    setTold(staged.files);
    setMessages((list) => [...list, { role: 'user', text: shown, files: names.length ? names : undefined }]);
    const said = withFileNote(shown, names);
    // What the assistant can read travels with the turn; the rest is only named to it (and still attached on create).
    turn.mutate({
      said: sessionId === null && preset ? `${said}\\n${projectNote(preset.id, preset.name)}`.slice(0, 4000) : said,
      files: splitTurnFiles(fresh, me.upload.analyze_extensions).send,
      fresh,
    });
  };

  /** Speech lands in the text box, after what is already typed: the person reads it, fixes it and sends it. */
  const speak = () => {
    setLanded(false);
    void voice.start((heard) => {
      setText((current) => (current.trim() ? `${current.trimEnd()} ${heard}` : heard).slice(0, 4000));
      setLanded(true);
      input.current?.focus();
    });
  };

  const restart = () => {
    voice.cancel();
    setSessionId(null); setMessages([]); setResult(null); setFailure(null); setDone(null); setText(''); setLanded(false);
    setDrafts([]); setRequests([]); setSelectedId(null); setPanelOpen(false);
    staged.clear(); setTold([]);
    input.current?.focus();
  };

  useEffect(() => { end.current?.scrollIntoView({ behavior: 'smooth', block: 'end' }); }, [messages, turn.isPending, result, done]);

  const items = panelItems(drafts, requests);
  const selected = items.find((item) => item.id === selectedId) ?? null;
  const ready = readyDrafts(drafts).length;
  const projectName = (id: string | null | undefined) => projects.data?.find((p) => p.id === id)?.name;
  const gaps = Object.values(result?.gaps ?? {});
  const idle = !busy;
  const pending = showCard && idle ? result?.pending ?? null : null;
  const capability = idle ? result?.capability ?? null : null;
  const showCapability = !!capability && (capability.state !== 'pending' || showCard);
  const answer = idle ? result?.answer ?? null : null;
  const create = (target: { draftKey: string } | { all: true }) => confirm.mutate({ action: 'create_request', files: staged.files, ...target });

  return (
    <div className="voice">
      <header className="voice-head">
        <div>
          <span className="eyebrow"><Bi k="chat.eyebrow" /></span>
          <h1><Bi k="chat.title" /></h1>
        </div>
        <div className="voice-tools">
          {sessionId !== null && <button type="button" className="btn sm ghost" onClick={restart} disabled={busy}><Bi k="chat.restart" /></button>}
        </div>
      </header>

      <section className={`voice-chat chat-two${staged.dragging ? ' chat-drop' : ''}`} aria-label={both('chat.region')} {...staged.dropZone}>
        <div className="voice-log" aria-live="polite" aria-relevant="additions">
          <p className="bubble bot"><Bi k="chat.greeting" /></p>
          {preset && messages.length === 0 && <p className="muted small" role="status"><Bi k="chat.forProject" vars={{ name: preset.name }} /></p>}
          {messages.map((m, i) => (m.made ? (
            <p key={i} className="bubble bot chat-done" role="status">
              <Bi k="chat.createdLine" />
              {m.made.map((request) => <Link key={request.id} to={`/r/${request.id}`}>{request.code}</Link>)}
              <span><Bi k="chat.keepTalking" /></span>
            </p>
          ) : (
            <Fragment key={i}>
              <p className={`bubble ${m.role === 'user' ? 'me' : 'bot'}`}>
                {m.text}
                {m.files && <span className="bubble-files">📎 {m.files.join(', ')}</span>}
              </p>
              {m.drive && <DriveCard drive={m.drive} />}
            </Fragment>
          )))}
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
          {!result?.ready && !pending && !capability && result?.draft && gaps.length > 0 && messages.length > 0 && idle && !result.refused && (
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

        <RequestsPanel items={items} selected={selected} projectName={projectName} open={panelOpen} ready={ready} busy={busy}
          files={staged.files.length}
          onSelect={(id) => { setSelectedId(id); setPanelOpen(true); }}
          onToggle={() => setPanelOpen((open) => !open)}
          onCreate={(draftKey) => create({ draftKey })}
          onCreateAll={() => create({ all: true })}
          onMore={() => { if (onPhone()) setPanelOpen(false); input.current?.focus(); }} />

        <div className="chat-compose">
          <form className="voice-input chat-input" onSubmit={(e) => { e.preventDefault(); send(text); }}>
            <FileChips files={staged.files} onRemove={busy ? undefined : (file) => { staged.remove(file); setTold((list) => list.filter((f) => f !== file)); }} label={both('chat.toAttach')} />
            <ClipButton extensions={me.upload.extensions} onPick={staged.add} disabled={confirm.isPending} />
            <MicButton voice={voice} disabled={busy} onStart={speak} />
            <textarea ref={input} className="input" rows={2} value={text} maxLength={4000} aria-label={both('chat.need')}
              placeholder={t('chat.placeholder')} disabled={turn.isPending}
              onChange={(e) => { setText(e.target.value); setLanded(false); }}
              onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(text); } }} />
            <button type="submit" className="btn primary" disabled={(!text.trim() && fresh.length === 0) || busy}><Bi k="btn.send" /></button>
          </form>
          <MicStatus voice={voice} landed={landed} />
          {staged.problem && <p className="err small chat-file-problem" role="alert">{staged.problem}</p>}
          <p className="muted small voice-notice"><Bi k="chat.notice" />{me.user.role === 'owner' && <Bi k="chat.ownerNotice" />}</p>
        </div>
      </section>
    </div>
  );
}
