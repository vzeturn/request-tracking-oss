import { lazy, Suspense, useId, useMemo, useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import type { AttachmentDto, CommentDto, EventDto } from '@shared';
import { fileUrl } from '../../../api';
import { FileList } from '../../../components/Files';
import { resolverFrom } from '../../../components/rich/refs';
import { Icon, type IconName } from '../../../components/Icon';
import { withAi } from '../../../components/AiMark';
import { ago, dayTime } from '../../../components/ui';
import { isPendingComment } from '../../../undo';
import { fold, runSummary, toEntry, type Entry } from './looks';
import { Bi } from '../../../i18n/Bi';
import { both, type Key } from '../../../i18n';

const RichText = lazy(() => import('../../../components/rich/RichText'));

const KIND_TAG: Record<string, { label: Key; cls: string; icon: IconName } | undefined> = {
  question: { label: 'ti.question', cls: 'q', icon: 'question' }, answer: { label: 'ti.answer', cls: 'a', icon: 'chat' }, decision: { label: 'ti.decision', cls: 'd', icon: 'seal' },
};
const SOURCE: Record<string, string> = { discord: 'qua Discord', mcp: 'qua AI' };
const initials = (name: string): string => name.split(/\s+/).filter(Boolean).slice(0, 2).map((word) => word[0]!.toUpperCase()).join('');

/** "5 phút trước", with the exact time on hover and for screen readers. */
export const When = ({ at, inert = false }: { at: string; inert?: boolean }) => (
  <time dateTime={at} data-tip={dayTime(at)} title={inert ? dayTime(at) : undefined} tabIndex={inert ? undefined : 0}>{ago(at)}</time>
);

export type Files = (commentId: number) => AttachmentDto[];

function Text({ text }: { text: string }) {
  const [open, setOpen] = useState(false);
  if (text.length <= 90) return <p className="tl-text">{withAi(text)}</p>;
  return <button type="button" className={`tl-text more${open ? ' open' : ''}`} aria-expanded={open} onClick={() => setOpen(!open)}>{withAi(text)}</button>;
}

/** Long notes (AI acceptance reports, tables) open folded: the gist shows, the rest is one tap away. */
const isLong = (body: string): boolean => body.length > 700 || body.split('\n').length > 14 || /^\s*\|.*\|\s*$/m.test(body);

function Clamp({ long, children }: { long: boolean; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const id = useId();
  if (!long) return <>{children}</>;
  return (
    <>
      <div id={id} className={`tl-clamp${open ? ' open' : ''}`}>{children}</div>
      <button type="button" className="btn ghost sm tl-clamp-toggle" aria-expanded={open} aria-controls={id} onClick={() => setOpen(!open)}>
        <Icon name={open ? 'chevronUp' : 'chevronDown'} size={14} /><Bi k={open ? 'ti.collapse' : 'ti.expand'} />
      </button>
    </>
  );
}

/** What a person wrote: avatar, tags, the text and its pictures inline. */
export function Bubble({ comment, files, bare = false }: { comment: CommentDto; files: Files; bare?: boolean }) {
  const tag = KIND_TAG[comment.kind];
  const own = files(comment.id);
  // files() builds a fresh array each render; key the resolver on the attachments themselves so markdown is parsed once.
  const fileKey = own.map((file) => `${file.id}:${file.filename}`).join('|');
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const resolve = useMemo(() => resolverFrom(new Map(own.map((file) => [file.filename, fileUrl(file.id)])), new Map()), [fileKey]);
  const plain = <p className="pre">{comment.body}</p>;
  return (
    <div className={`tl-bubble ${comment.kind}${comment.internal ? ' internal' : ''}${bare ? ' bare' : ''}`}>
      {!bare && (
        <div className="tl-by">
          <b>{withAi(comment.author)}</b>
          {tag && <span className={`tag ${tag.cls}`}><Icon name={tag.icon} size={12} /><Bi k={tag.label} /></span>}
          {comment.internal && <span className="tag"><Icon name="lock" size={12} /><Bi k="ti.internal" /></span>}
          <span className="tl-meta"><When at={comment.created_at} />{SOURCE[comment.source] ? ` · ${SOURCE[comment.source]}` : ''}</span>
        </div>
      )}
      {/* Comments are markdown (bold, lists, tables, pictures); plain text reads the same while the renderer loads. */}
      <Clamp long={isLong(comment.body)}>
        <Suspense fallback={plain}><RichText markdown={comment.body} resolve={resolve} /></Suspense>
      </Clamp>
      {own.length > 0 && <FileList files={own} />}
    </div>
  );
}

export function CommentItem({ comment, files, fresh }: { comment: CommentDto; files: Files; fresh: boolean }) {
  // A comment the server has not confirmed yet (RT-0366 L2) shows muted, with "đang gửi".
  const sending = isPendingComment(comment);
  return (
    <li className={`tl-item tl-comment${fresh ? ' tl-new' : ''}${sending ? ' tl-sending' : ''}`} aria-busy={sending || undefined}>
      <span className={`tl-avatar avatar ${comment.author_kind}`} aria-hidden="true">
        {comment.author_kind === 'agent' ? <Icon name="sparkle" size={14} /> : initials(comment.author)}
      </span>
      <Bubble comment={comment} files={files} />
      {sending && <span className="tl-sending-note small muted"><Bi k="ti.sending" /></span>}
    </li>
  );
}

function Head({ entry }: { entry: Entry }) {
  return (
    <div className="tl-head">
      <b><Bi k={entry.look.label} ai /></b>
      {entry.from && <span className="tl-chip">{entry.from}</span>}
      {entry.from && entry.to && <span className="tl-arrow" aria-label={both('ti.movedTo')}>→</span>}
      {entry.to && <span className={`tl-chip to t-${entry.look.tone}`}>{entry.to}</span>}
    </div>
  );
}

const EVIDENCE_PATH = /\/evidence\/([0-9a-f-]{36})/;

/** A signed evidence bundle (RT-0517) opens its check page, where the signature is verified in the browser. */
function EvidenceLink({ detail }: { detail: string }) {
  const id = EVIDENCE_PATH.exec(detail)?.[1];
  if (!id) return null;
  return <Link className="btn ghost sm" to={`/evidence/${id}`}><Icon name="seal" size={14} /><Bi k="ti.verify" /></Link>;
}

/** A milestone: tone-coloured mark, what changed, who and when; the note written with it shows inside. */
export function EventItem({ event, comment, files, live, fresh }: {
  event: EventDto; comment?: CommentDto; files: Files; live: boolean; fresh: boolean;
}) {
  const entry = toEntry(event);
  return (
    <li className={`tl-item tl-key t-${entry.look.tone}${live ? ' live' : ''}${fresh ? ' tl-new' : ''}`}>
      <span className="tl-mark" aria-hidden="true"><Icon name={entry.look.icon} size={14} /></span>
      <div className="tl-body">
        <Head entry={entry} />
        {entry.text && !(comment && comment.body.startsWith(entry.text.slice(0, 40))) && <Text text={entry.text} />}
        {comment && <Bubble comment={comment} files={files} bare />}
        {event.kind === 'evidence_signed' && <EvidenceLink detail={event.detail ?? ''} />}
        <div className="tl-meta"><span>{withAi(entry.actor)}</span><When at={entry.at} />{live && <span className="tl-live"><Bi k="ti.live" /></span>}</div>
      </div>
    </li>
  );
}

function MinorLine({ entry }: { entry: Entry }) {
  return (
    <li className={`tl-minor-line t-${entry.look.tone}`}>
      <Icon name={entry.look.icon} size={12} />
      <span className="tl-minor-text"><b><Bi k={entry.look.label} ai /></b>{entry.text && <> {withAi(entry.text)}</>}{entry.to && <span className={`tl-chip to t-${entry.look.tone}`}>{entry.to}</span>}</span>
      <When at={entry.at} />
    </li>
  );
}

/** Routine bookkeeping between two milestones: one line, opening into compact rows. */
export function MinorRun({ events, fresh }: { events: EventDto[]; fresh: boolean }) {
  const [open, setOpen] = useState(false);
  const id = useId();
  const entries = fold(events);
  if (entries.length === 1) {
    return <li className={`tl-item tl-minor single${fresh ? ' tl-new' : ''}`}><span className="tl-dot" aria-hidden="true" /><ol className="tl-minor-list"><MinorLine entry={entries[0]!} /></ol></li>;
  }
  const last = entries[entries.length - 1]!;
  return (
    <li className={`tl-item tl-minor${open ? ' open' : ''}${fresh ? ' tl-new' : ''}`}>
      <span className="tl-dot" aria-hidden="true" />
      <div className="tl-body">
        <button type="button" className="tl-run" aria-expanded={open} aria-controls={id} onClick={() => setOpen(!open)}>
          <span className="tl-run-count num"><Bi k="run.updates" vars={{ n: entries.length }} /></span>
          <span className="tl-run-sum">{runSummary(entries).map(([n, k], i) => <span key={k}>{i > 0 && ' · '}{n} <Bi k={k} /></span>)}</span>
          <When at={last.at} inert />
          <Icon name="arrowDown" size={12} />
        </button>
        <div className="tl-fold" id={id} hidden={!open}>
          <ol className="tl-minor-list">{entries.map((entry) => <MinorLine key={entry.key} entry={entry} />)}</ol>
        </div>
      </div>
    </li>
  );
}
