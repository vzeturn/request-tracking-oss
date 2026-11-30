import { Fragment, useState } from 'react';
import { buildTimeline, filterTimeline, type RequestDetail, type TimelineFilter, type TimelineItem } from '@shared';
import { day } from '../../../components/ui';
import { Composer } from './Composer';
import { CommentItem, EventItem, MinorRun, type Files } from './Items';
import './timeline.css';
import { Bi } from '../../../i18n/Bi';
import { both, type Key } from '../../../i18n';

const FILTERS: { id: TimelineFilter; label: Key }[] = [
  { id: 'all', label: 'tl.all' }, { id: 'talk', label: 'tl.talk' }, { id: 'status', label: 'tl.status' },
];
const RELATIVE_DAYS = new Set<string>(['tl.today', 'tl.yesterday']);
/** A long history opens on its first step and its latest few; the middle waits behind one button. */
const LONG = 5;
const TAIL = 3;

function dayLabel(iso: string): string {
  const label = day(iso);
  if (label === day(new Date().toISOString())) return 'tl.today';
  if (label === day(new Date(Date.now() - 86_400_000).toISOString())) return 'tl.yesterday';
  return label;
}

/**
 * The request's timeline (RT-0158): a summary of where it stands, then everything that happened, oldest first, with
 * milestones standing out, bookkeeping folded, what people wrote shown inline, and the composer at the end.
 */
export function Timeline({ request, onChange }: { request: RequestDetail; onChange: (next: RequestDetail) => void }) {
  const items = buildTimeline(request.events, request.comments);
  const [filter, setFilter] = useState<TimelineFilter>('all');
  const [expanded, setExpanded] = useState(false);
  // What was on screen when the page opened; anything added after it (a reply, a new step) gets a brief highlight.
  const [seen] = useState(() => new Set(items.map((item) => item.key)));

  const shown = filterTimeline(items, filter);
  const counts = Object.fromEntries(FILTERS.map((f) => [f.id, filterTimeline(items, f.id).length])) as Record<TimelineFilter, number>;
  const hidden = !expanded && shown.length > LONG ? shown.length - 1 - TAIL : 0;
  const visible = hidden ? [shown[0]!, ...shown.slice(-TAIL)] : shown;
  const files: Files = (commentId) => request.attachments.filter((file) => file.comment_id === commentId);
  const lastWait = request.status === 'in_progress' && request.waiting_on
    ? [...request.events].sort((a, b) => b.id - a.id).find((e) => e.kind === 'waiting')?.id : undefined;

  const render = (item: TimelineItem) => {
    const fresh = !seen.has(item.key);
    if (item.type === 'comment') return <CommentItem comment={item.comment} files={files} fresh={fresh} />;
    if (item.type === 'minor') return <MinorRun events={item.events} fresh={fresh} />;
    return <EventItem event={item.event} comment={item.comment} files={files} live={item.event.id === lastWait} fresh={fresh} />;
  };

  return (
    <section className="card tl-card" id="reply" aria-labelledby="tl-title">
      <div className="card-head tl-top">
        <h2 id="tl-title"><Bi k="tl.title" /> <span className="muted num">({items.length})</span></h2>
        <div className="tl-filters" role="group" aria-label={both('tl.filter')}>
          {FILTERS.map((f) => (
            <button key={f.id} type="button" className="tl-filter" aria-pressed={filter === f.id} onClick={() => setFilter(f.id)}>
              <Bi k={f.label} /><span className="num">{counts[f.id]}</span>
            </button>
          ))}
        </div>
      </div>
      <div className="tl-stream">
        {visible.length === 0 && <p className="hint"><Bi k={filter === 'talk' ? 'tl.noTalk' : 'tl.nothing'} /></p>}
        <ol className="tl-list" key={filter}>
          {visible.map((item, i) => {
            const label = dayLabel(item.at);
            const newDay = i === 0 || dayLabel(visible[i - 1]!.at) !== label;
            return (
              <Fragment key={item.key}>
                {newDay && <li className="tl-day"><span>{RELATIVE_DAYS.has(label) ? <Bi k={label as Key} /> : label}</span></li>}
                {render(item)}
                {hidden > 0 && i === 0 && (
                  <li className="tl-gap">
                    <button type="button" className="tl-more" onClick={() => setExpanded(true)}><Bi k="tl.showEarlier" vars={{ n: hidden }} /></button>
                  </li>
                )}
              </Fragment>
            );
          })}
        </ol>
      </div>
      <Composer request={request} onChange={onChange} />
    </section>
  );
}
