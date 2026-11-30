import { EvidenceCard } from './detail/EvidenceCard';
import { AutoEvidenceCard } from './detail/AutoEvidence';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Suspense, lazy, useState, type ReactNode } from 'react';
import { Link, useParams } from 'react-router-dom';
import {
  STATUS_LABELS,
  AUTO_ACCEPT_DAYS, autoAcceptAt, plainText, requestCode, resumeText, shownFields, type RequestDetail,
} from '@shared';
import { api, fileUrl } from '../api';
import { resolverFrom } from '../components/rich/refs';
import { AiMark, withAi } from '../components/AiMark';
import { useMe } from '../App';
import { useLive } from '../live';
import { UndoProvider, useOptimisticView } from '../useUndo';
import { FileList } from '../components/Files';
import { Icon, PRIORITY_ICON, SEVERITY_ICON, TYPE_ICON } from '../components/Icon';
import { Failed, Loading, ProjectTag, StatusPill, ago, day, dayTime, errorText, useProjectHue, useToast } from '../components/ui';
import { Timeline } from './detail/timeline/Timeline';
import { Summary } from './detail/timeline/Summary';
import { DetailTabs, defaultTab } from './detail/DetailTabs';
import { ActionDock, SidePanel } from './detail/SidePanel';
import { Tasks } from './detail/Tasks';
import { InvestigationCard } from './detail/InvestigationCard';
import { TriageCard } from './detail/TriageCard';
import { diffNotesTab, useDiffNotes } from './detail/DiffNotes';
import './detail/detail.css';
import './detail/evidence.css';
import { Bi } from '../i18n/Bi';
import { both, t, tVi, tip } from '../i18n';

// Markdown + sanitiser load with the first description shown, not with the app.
const RichText = lazy(() => import('../components/rich/RichText'));

/** Characters of a description shown open; a longer one starts folded (RT-0863), its gist is already in the summary. */
const LONG_TEXT = 360;

/** A labelled block of the request's content; a long one waits behind its label. */
function Fold({ label, long, children }: { label: ReactNode; long: boolean; children: ReactNode }) {
  if (!long) return <div><h3>{label}</h3>{children}</div>;
  return <details className="fold"><summary><h3>{label}</h3><span className="muted small"><Bi k="d.clickOpen" /></span></summary>{children}</details>;
}

/** The date a silent delivery closes on its own (ADR 0015); any reply in the conversation moves it. */
function AutoAcceptNote({ request }: { request: RequestDetail }) {
  const at = autoAcceptAt(request);
  if (!at || request.waiting_on === 'owner') return null;
  return <p className="small mt-2 muted">Không có phản hồi trong {AUTO_ACCEPT_DAYS} ngày, yêu cầu sẽ tự nghiệm thu lúc <b className="num">{resumeText(at)}</b>. Mọi phản hồi trong Dòng thời gian sẽ tính lại thời hạn.</p>;
}

/** What happens to a request between sending it and the owner's decision (RT-0159), so the requester is never left guessing. */
function IntakeBanner({ request }: { request: RequestDetail }) {
  const reading = request.intake === 'reading';
  return (
    <div className="banner info" role="status">
      <h3>{reading ? <Bi k="d.aiReading" ai /> : <Bi k="d.waitOwner" />}</h3>
      <p>{reading
        ? <>Trong vài phút <AiMark /> kiểm tra yêu cầu đã đủ rõ chưa: thiếu gì sẽ hỏi bạn ngay tại đây (thường chỉ cần bấm chọn), đủ rồi sẽ chuẩn hoá và chuyển chủ dự án duyệt. Bạn không cần làm gì thêm.</>
        : 'Yêu cầu đã được sơ duyệt và nằm trong hàng chờ của chủ dự án. Có thông tin mới thì sửa nội dung hoặc trả lời ở Diễn biến.'}</p>
      <ol className="intake-steps" aria-label={both('d.intakeSteps')}>
        <li><Bi k="d.stepSent" /></li>
        <li aria-current={reading ? 'step' : undefined}><Bi k="d.stepAi" ai /></li>
        <li aria-current={reading ? undefined : 'step'}><Bi k="d.stepOwner" /></li>
      </ol>
    </div>
  );
}

/** An offered answer by its index, or a typed one (RT-0553). */
type Answer = number | string;
/** The server stores a typed answer as "Trả lời: <text>" within the 5000-character comment limit. */
const MAX_ANSWER_TEXT = 4991;

/** The one-tap answers of a question, plus "other" with a typed answer; read-only, with who answers it, for an account that cannot answer. */
function AnswerOptions({ request, onAnswer }: { request: RequestDetail; onAnswer?: (answer: Answer) => void }) {
  const [typing, setTyping] = useState(false);
  const [text, setText] = useState('');
  // No offered options (RT-0873): whoever the request waits on still replies right here, and the reply resumes the work.
  if (request.waiting_options.length === 0) {
    if (!onAnswer) return null;
    const typed = text.trim();
    return (
      <form className="mt-2" onSubmit={(event) => { event.preventDefault(); if (typed) { onAnswer(typed); setText(''); } }}>
        <textarea className="input" rows={3} maxLength={MAX_ANSWER_TEXT} value={text} aria-label={both('d.replyWaiting')}
          placeholder={t('d.replyPh')} data-tip={tVi('d.replyPh')} onChange={(event) => setText(event.target.value)} />
        <p className="mt-2 row">
          <button type="submit" className="btn primary sm" disabled={!typed}><Bi k="d.sendGo" /></button>
          <a href="#reply" className="link small"><Bi k="d.needFile" /></a>
        </p>
      </form>
    );
  }
  if (onAnswer) {
    const typed = text.trim();
    return (
      <>
        <div className="answers" role="group" aria-label={both('d.pickAnswer')}>
          {request.waiting_options.map((option, index) => <button key={option} type="button" className="btn sm" onClick={() => onAnswer(index)}>{option}</button>)}
          <button type="button" className="btn ghost sm" aria-expanded={typing} aria-controls="answer-other" onClick={() => setTyping(!typing)}><Bi k="d.other" /></button>
        </div>
        {typing && (
          <form id="answer-other" className="mt-2" onSubmit={(event) => { event.preventDefault(); if (typed) onAnswer(typed); }}>
            <textarea className="input" rows={3} maxLength={MAX_ANSWER_TEXT} value={text} autoFocus aria-label={both('d.yourAnswer')}
              placeholder={t('d.otherPh')} data-tip={tVi('d.otherPh')} onChange={(event) => setText(event.target.value)} />
            <p className="mt-2">
              <button type="submit" className="btn primary sm" disabled={!typed}><Bi k="d.sendAnswer" /></button>{' '}
              <button type="button" className="btn ghost sm" onClick={() => { setTyping(false); setText(''); }}><Bi k="btn.cancel" /></button>
            </p>
          </form>
        )}
      </>
    );
  }
  const answerer = request.waiting_on === 'owner' ? 'chủ dự án' : 'bên gửi yêu cầu';
  return (
    <>
      <ul className="answers answers-readonly" aria-label={both('d.optionsWaiting')}>
        {request.waiting_options.map((option) => <li key={option} className="chip">{option}</li>)}
      </ul>
      <p className="small mt-2">Chỉ {answerer} chọn được phương án; tài khoản bạn đang đăng nhập chỉ xem.</p>
    </>
  );
}

function StatusBanner({ request, onAudit, onAnswer }: { request: RequestDetail; onAudit?: () => void; onAnswer?: (answer: Answer) => void }) {
  if (request.status === 'accepted' && request.audit === 'pending') {
    return (
      <div className="banner review">
        <h3><Bi k="d.audit" /></h3>
        <p><AiMark /> đã tự kiểm tra và đóng yêu cầu này. Khoảng 1 trong 5 yêu cầu như vậy được nhờ một người kiểm lại: mở sản phẩm, đối chiếu với phần “Đã kiểm tra trước khi bàn giao” bên dưới.</p>
        {onAudit && <p className="mt-2"><button type="button" className="btn primary sm" onClick={onAudit}><Bi k="d.auditOk" /></button></p>}
        <p className="small mt-2">Chưa đạt? Bấm “Mở lại để bổ sung” ở mục Thao tác kèm lý do.</p>
      </div>
    );
  }
  if (request.status === 'submitted' && request.intake) return <IntakeBanner request={request} />;
  if (request.status === 'needs_info') {
    const question = [...request.comments].reverse().find((comment) => comment.kind === 'question');
    return (
      <div className="banner warn">
        <h3><Bi k="d.needInfo" /></h3>
        {question && <p className="pre">{question.body}</p>}
        <AnswerOptions request={request} onAnswer={onAnswer} />
        <p className="small mt-2"><a href="#reply" className="link">Trả lời ở khung trả lời cuối Dòng thời gian</a>, có thể đính kèm ảnh và tệp. Yêu cầu sẽ tự quay lại bước “{STATUS_LABELS[request.resume_status ?? 'submitted']}”.</p>
      </div>
    );
  }
  if (request.status === 'cancelled' && request.merged_into) {
    return (
      <div className="banner info">
        <h3><Bi k="d.mergedInto" /> <Link className="link num" to={`/r/${request.merged_into}`}>{requestCode(request.merged_into)}</Link></h3>
        <p>Yêu cầu này trùng nội dung nên được gộp làm một; nội dung, tệp và chi phí đã chuyển sang đó. Mọi trao đổi tiếp theo ở {requestCode(request.merged_into)}.</p>
      </div>
    );
  }
  if (request.status === 'rejected' || request.status === 'cancelled') {
    return (
      <div className="banner danger">
        <h3>{request.status === 'rejected' ? (request.decided_by ? <Bi k="d.rejectedBy" vars={{ who: request.decided_by }} /> : <Bi k="d.rejected" />) : <Bi k="d.cancelled" />}</h3>
        {request.status === 'rejected' && request.decision_note && <p className="pre">{request.decision_note}</p>}
        {request.actions.includes('reopen') && (request.status === 'rejected'
          ? <p className="small mt-2">Không đồng ý hoặc có thông tin mới? Bấm “Đề nghị chủ dự án xem lại” ở mục Thao tác kèm lý do; chủ dự án sẽ tự xem và quyết định.</p>
          : <p className="small mt-2">Có thông tin mới? Bấm “Mở lại để bổ sung” ở mục Thao tác, yêu cầu sẽ quay lại chờ duyệt.</p>)}
      </div>
    );
  }
  if (request.status === 'accepted' && request.actions.includes('reopen')) {
    return <div className="banner ok"><h3>{request.self_checked && !request.partner_check ? <Bi k="d.doneChecked" /> : <Bi k="d.accepted" />}</h3><p>Cần bổ sung hoặc phát sinh thêm? Bấm “Mở lại để bổ sung” ở mục Thao tác, yêu cầu sẽ quay lại chờ duyệt.</p></div>;
  }
  if (request.status === 'in_progress' && request.waiting_on) {
    return (
      <div className={`banner ${request.waiting_on === 'scheduled' || request.waiting_on === 'hub' ? 'info' : 'warn'}`}>
        <h3>{request.waiting_on === 'scheduled' ? <Bi k="d.aiScheduled" ai /> : <Bi k="d.paused" vars={{ why: t(`wait.${request.waiting_on}`).toLowerCase() }} viVars={{ why: tVi(`wait.${request.waiting_on}`).toLowerCase() }} />}</h3>
        <p className="pre">{request.waiting_note}</p>
        {request.waiting_on === 'hub' && request.waiting_blocked_by && (
          <p className="small mt-2">Năng lực đang được xây ở <Link to={`/r/${request.waiting_blocked_by.id}`} className="link">{request.waiting_blocked_by.code}</Link> ({request.waiting_blocked_by.title}). Không cần ai làm gì: bàn giao xong yêu cầu đó, <AiMark /> tự làm tiếp yêu cầu này.</p>
        )}
        {request.waiting_until && <p className="small mt-2">{Date.parse(request.waiting_until) <= Date.now() ? withAi('Đã có trả lời hoặc đã đến giờ hẹn: AI đang được gọi làm tiếp.') : <>Dự kiến tiếp tục lúc <b className="num">{resumeText(request.waiting_until)}</b>; đến giờ <AiMark /> sẽ được nhắc làm tiếp.</>}</p>}
        <AnswerOptions request={request} onAnswer={onAnswer} />
        {request.handoff_note && <details className="small mt-2"><summary><Bi k="d.handoff" /> <AiMark /> <Bi k="d.internal" /></summary><p className="pre mt-1">{request.handoff_note}</p></details>}
        {request.waiting_on === 'partner' && !onAnswer && <p className="small mt-2">Bên gửi yêu cầu trả lời ở đây hoặc ở khung trả lời cuối Dòng thời gian để công việc tiếp tục.</p>}
      </div>
    );
  }
  if (request.status === 'delivered') {
    // RT-1521: the AI hub could not accept it by itself and asks the owner one tap, listing exactly what needs a person.
    if (request.waiting_on === 'owner' && request.waiting_options.length > 0) {
      return (
        <div className="banner warn">
          <h3><Bi k="d.selfAsk" /></h3>
          <p className="pre">{request.waiting_note}</p>
          <AnswerOptions request={request} onAnswer={onAnswer} />
        </div>
      );
    }
    if (request.partner_check) {
      return (
        <div className="banner review">
          <h3><Bi k="d.checkToAccept" /></h3>
          <p className="pre">{request.partner_check}</p>
          <p className="small mt-2">Đạt thì bấm Nghiệm thu, chưa đạt thì bấm “Chưa đạt, làm lại” kèm lý do.</p>
          <AutoAcceptNote request={request} />
        </div>
      );
    }
    return <div className="banner review"><h3><Bi k="d.delivered" /></h3><p>Kiểm tra theo phần Giải pháp và Kết quả bên dưới, rồi bấm Nghiệm thu hoặc “Chưa đạt, làm lại” kèm lý do.</p><AutoAcceptNote request={request} /></div>;
  }
  return null;
}

/** The page; a change made here waits 5 seconds for "Hoàn tác" (RT-0366 L2) and is sent at once when the page is left. */
export function RequestDetailPage() {
  return <UndoProvider><RequestDetailView /></UndoProvider>;
}

function RequestDetailView() {
  const id = Number(useParams().id);
  const me = useMe();
  const toast = useToast();
  const queryClient = useQueryClient();
  const hueOf = useProjectHue();
  // Changes made in another window, by the partner or by the AI, show here without a reload (RT-0366).
  useLive(id);
  // The cache holds the server's copy; changes waiting for their 5 seconds are laid over it (RT-0366 L2).
  const view = useOptimisticView(id);
  const query = useQuery({ queryKey: ['request', id], queryFn: () => api.request(id), select: view, enabled: Number.isInteger(id) && id > 0,
    // While the AI reads a fresh request, look again each minute so its questions or the hand-over show up on their own.
    refetchInterval: (q) => (q.state.data?.intake === 'reading' ? 60_000 : false) });
  const notes = useDiffNotes(id);
  const apply = (next: RequestDetail) => {
    queryClient.setQueryData(['request', id], next);
    void queryClient.invalidateQueries({ queryKey: ['requests'] });
  };
  if (query.isPending) return <div className="page"><Loading lines={8} /></div>;
  if (query.error) return <div className="page"><Failed error={query.error} retry={() => void query.refetch()} /></div>;
  const r = query.data;
  const own = r.attachments.filter((file) => file.comment_id === null);
  const resolveImage = resolverFrom(new Map(own.map((file) => [file.filename, fileUrl(file.id)])), new Map());
  const canAttach = me.user.role === 'owner' || (me.user.role === 'partner' && !['accepted', 'rejected', 'cancelled'].includes(r.status));
  const content = r as unknown as Record<string, string>;

  const addFiles = async (list: FileList | null) => {
    for (const file of [...(list ?? [])]) {
      try { await api.upload(id, file, false); } catch (error) { toast(`${file.name}: ${errorText(error)}`, true); }
    }
    void query.refetch();
  };
  const removeFile = async (fileId: string) => {
    try { await api.removeFile(fileId); void query.refetch(); } catch (error) { toast(errorText(error), true); }
  };

  return (
    <div className="page detail-page">
      <header className="detail-head">
        <div className="crumb"><Link to="/"><Bi k="d.crumb" /></Link> / {r.code}</div>
        <div className="eyebrow mt-2">{r.code} · {r.project_name}{r.tenant_name ? ` · ${r.tenant_name}` : ''}</div>
        <h1>{r.title}</h1>
        <div className="row">
          <StatusPill status={r.status} waitingOn={r.waiting_on} />
          <span className="chip"><ProjectTag name={r.project_name} hue={hueOf(r.project_id)} /></span>
          {r.tenant_name && <span className="chip plain" role="img" data-tip={tip('d.customer', { name: r.tenant_name })} aria-label={both('d.customer', { name: r.tenant_name })}><Icon name="user" size={14} /><span aria-hidden="true">{r.tenant_name}</span></span>}
          <span className="chip" role="img" data-tip={`${t('d.type', { name: t(`type.${r.type}`) })} · ${tVi('d.type', { name: tVi(`type.${r.type}`) })}`} aria-label={`${t('d.type', { name: t(`type.${r.type}`) })} ${tVi('d.type', { name: tVi(`type.${r.type}`) })}`}><Icon name={TYPE_ICON[r.type]} size={14} /><span aria-hidden="true"><Bi k={`type.${r.type}`} /></span></span>
          <span className={`chip prio ${r.priority}`} role="img" data-tip={`${t('d.prio', { name: t(`prio.${r.priority}`) })} · ${tVi('d.prio', { name: tVi(`prio.${r.priority}`) })}`} aria-label={`${t('d.prio', { name: t(`prio.${r.priority}`) })} ${tVi('d.prio', { name: tVi(`prio.${r.priority}`) })}`}><Icon name={PRIORITY_ICON[r.priority]} size={14} /><span aria-hidden="true"><Bi k={`prio.${r.priority}`} /></span></span>
          {r.unblocker && <span className="chip prio urgent"><Bi k="d.unblocker" /></span>}
          {r.claim_account && Date.parse(r.claim_until) > Date.now() && <span className="chip prio normal" data-tip={tip('d.claimed', { name: r.claim_account })}>{r.claim_account}</span>}
          {r.requires_imac && <span className="chip prio high"><Bi k="d.imacOnly" /></span>}
          {r.severity && <span className={`chip sev ${r.severity}`} role="img" data-tip={`${t('d.sev', { name: t(`sev.${r.severity}`) })} · ${tVi('d.sev', { name: tVi(`sev.${r.severity}`) })}`} aria-label={`${t('d.sev', { name: t(`sev.${r.severity}`) })} ${tVi('d.sev', { name: tVi(`sev.${r.severity}`) })}`}><Icon name={SEVERITY_ICON[r.severity]} size={14} /><span aria-hidden="true"><Bi k={`sev.${r.severity}`} /></span></span>}
          <span className="chip plain" role="img" data-tip={tip('d.requester', { name: r.requester_name })} aria-label={both('d.requester', { name: r.requester_name })}><Icon name="user" size={14} /><span aria-hidden="true">{r.requester_name}</span></span>
          <span className="chip plain" tabIndex={0} role="img" data-tip={tip('d.sentAt', { when: dayTime(r.created_at) })} aria-label={both('d.sentAt', { when: dayTime(r.created_at) })}><Icon name="clock" size={14} /><span aria-hidden="true">{ago(r.created_at)}</span></span>
        </div>
      </header>

      <Summary request={r} />
      <StatusBanner request={r} onAnswer={(r.status === 'in_progress' && (me.user.role === r.waiting_on || (me.user.role === 'owner' && r.waiting_on === 'partner'))) || (r.status === 'needs_info' && r.actions.includes('resubmit')) || (r.status === 'delivered' && me.user.role === 'owner' && r.waiting_on === 'owner' && r.waiting_options.length > 0) ? (answer) => { api.answer(id, answer).then((next) => { apply(next); toast('Đã ghi câu trả lời, AI sẽ làm tiếp'); }).catch((error: unknown) => toast(errorText(error), true)); } : undefined} onAudit={me.user.role === 'owner' || me.user.role === 'partner' ? () => { api.passAudit(id).then((next) => { apply(next); toast('Đã ghi kiểm tra chéo: đạt'); }).catch((error: unknown) => toast(errorText(error), true)); } : undefined} />

      <div className="split">
        <div className="stack">
          {(r.solution || r.result) && (
            <section className="card">
              <div className="card-head"><h2><Bi k="d.solResult" /></h2>{r.delivered_at && <span className="muted small"><Bi k="d.deliveredOn" vars={{ when: day(r.delivered_at) }} /></span>}</div>
              <div className="card-body dl">
                {r.solution && <div><h3><Bi k="d.solution" /></h3><p className="pre">{r.solution}</p></div>}
                {r.result && <div><h3><Bi k="d.result" /></h3><p className="pre">{r.result}</p></div>}
                {r.verification && <div><h3><Bi k="d.verification" /></h3><p className="pre">{r.verification}</p></div>}
                {r.partner_check && <div><h3><Bi k="d.partnerCheck" vars={{ org: r.org_name }} /></h3><p className="pre">{r.partner_check}</p></div>}
              </div>
            </section>
          )}

          <EvidenceCard request={r} onChange={apply} />
          <AutoEvidenceCard request={r} />
          <InvestigationCard request={r} onChange={apply} staff={me.user.role === 'owner'} />
          <TriageCard request={r} />

          <DetailTabs initial={defaultTab(r)} tabs={[
            { id: 'timeline', label: 'tab.timeline', icon: 'chat', panel: <Timeline request={r} onChange={apply} /> },
            { id: 'content', label: 'tab.content', icon: 'doc', panel: (
      <section className="card">
        <div className="card-head"><h2><Bi k="d.content" /></h2>{r.can_edit && <Link className="btn sm" to={`/r/${r.id}/edit`}><Bi k="d.editContent" /></Link>}</div>
        <div className="card-body dl">
          {shownFields(r.type).filter((field) => content[field]).map((field) => (
            <Fold key={field} label={<Bi k={`field.${field}`} />} long={field === 'description' && content[field]!.length > LONG_TEXT}>
              {field === 'acceptance_criteria'
                ? <ul className="criteria">{content[field]!.split('\n').filter((line) => line.trim()).map((line, i) => <li key={i}>{line.replace(/^[-*•\d.)\s]+/, '')}</li>)}</ul>
                : field === 'description'
                  ? <Suspense fallback={<p className="pre">{plainText(content[field]!)}</p>}><RichText markdown={content[field]!} resolve={resolveImage} /></Suspense>
                  : <p className="pre">{content[field]}</p>}
            </Fold>
          ))}
          {r.desired_date && <div><h3><Bi k="d.desiredDate" /></h3><p>{day(r.desired_date)}</p></div>}
        </div>
      </section>
            ) },
            { id: 'tasks', label: 'tab.tasks', icon: 'checkCircle', count: `${r.tasks_done}/${r.tasks_total}`, panel: <Tasks request={r} onChange={apply} /> },
            { id: 'files', label: 'tab.files', icon: 'paperclip', count: String(own.length), panel: (
      <section className="card">
        <div className="card-head">
          <h2><Bi k="d.files" /> <span className="muted num">({own.length})</span></h2>
          {canAttach && (
            <label className="btn sm"><Bi k="d.addFiles" />
              <input type="file" multiple hidden accept={me.upload.extensions.map((e) => `.${e}`).join(',')} onChange={(e) => { void addFiles(e.target.files); e.target.value = ''; }} />
            </label>
          )}
        </div>
        <div className="card-body">
          {own.length === 0 ? <p className="hint"><Bi k="d.noFiles" /></p>
            : <FileList files={own} onRemove={canAttach ? (file) => void removeFile(file.id) : undefined} />}
        </div>
      </section>
            ) },
            ...diffNotesTab(r, notes.data, apply),
          ]} />
        </div>
        <SidePanel request={r} onChange={apply} refetch={() => void query.refetch()} />
      </div>
      <ActionDock request={r} onChange={apply} refetch={() => void query.refetch()} />
    </div>
  );
}
