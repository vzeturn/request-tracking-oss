import type { CommentDto, EventDto } from './shared';

/**
 * The request's timeline as the requester reads it (RT-0158): events and comments in one stream, oldest first.
 * A milestone (sent, approved, delivered, waiting, done…) stands on its own line; the routine bookkeeping between two
 * milestones (tasks, estimates, logged hours, files) folds into one expandable line; a comment written together with
 * an action (the question with "Yêu cầu bổ sung", the reason with "Chưa đạt") is shown inside that action.
 * Pure: the web page renders it, the tests pin it.
 */

/** Event kinds only the owner and the AI see: session hand-off notes and the AI pre-review. */
export const INTERNAL_EVENT_KINDS: readonly string[] = ['handoff', 'ai_classified', 'ops_handover', 'ai_auto_approved', 'evidence_failed'];

/** Bookkeeping: shown under "Tất cả" only, folded into runs. Everything else is a milestone. */
const MINOR_KINDS = new Set([
  'task_added', 'task_updated', 'delivery_updated', 'work_logged', 'file_added', 'file_removed', 'content_edited', 'auto_evidence',
  'handoff', 'ai_classified', 'ops_handover', 'ai_auto_approved', 'evidence_failed',
]);

export const isMinorEvent = (kind: string): boolean => MINOR_KINDS.has(kind);

export type TimelineItem =
  | { type: 'event'; key: string; at: string; event: EventDto; comment?: CommentDto }
  | { type: 'comment'; key: string; at: string; comment: CommentDto }
  | { type: 'minor'; key: string; at: string; events: EventDto[] };

export type TimelineFilter = 'all' | 'talk' | 'status';

/** A comment and an action by the same person this close together are one step. */
const FUSE_MS = 2 * 60 * 1000;

const time = (iso: string): number => Date.parse(iso);

export function buildTimeline(events: readonly EventDto[], comments: readonly CommentDto[]): TimelineItem[] {
  const ordered = [...events].sort((a, b) => time(a.created_at) - time(b.created_at) || a.id - b.id);
  const fused = new Map<number, CommentDto>();
  const used = new Set<number>();
  for (const event of ordered) {
    // A pause and the question asked with it are one step too.
    if (!event.kind.startsWith('action:') && event.kind !== 'waiting') continue;
    const match = comments.find((c) => !used.has(c.id) && c.author === event.actor
      && Math.abs(time(c.created_at) - time(event.created_at)) <= FUSE_MS);
    if (match) { fused.set(event.id, match); used.add(match.id); }
  }

  type Entry = { at: string; order: number; event?: EventDto; comment?: CommentDto };
  const stream: Entry[] = [
    ...ordered.map((event, order): Entry => ({ at: event.created_at, order, event })),
    ...comments.filter((c) => !used.has(c.id)).map((comment): Entry => ({ at: comment.created_at, order: comment.id, comment })),
  ].sort((a, b) => time(a.at) - time(b.at) || (a.event ? 0 : 1) - (b.event ? 0 : 1) || a.order - b.order);

  const out: TimelineItem[] = [];
  for (const entry of stream) {
    if (entry.comment) {
      out.push({ type: 'comment', key: `c${entry.comment.id}`, at: entry.at, comment: entry.comment });
      continue;
    }
    const event = entry.event!;
    if (isMinorEvent(event.kind)) {
      const last = out[out.length - 1];
      if (last?.type === 'minor') { last.events.push(event); last.at = event.created_at; continue; }
      out.push({ type: 'minor', key: `m${event.id}`, at: event.created_at, events: [event] });
      continue;
    }
    out.push({ type: 'event', key: `e${event.id}`, at: event.created_at, event, comment: fused.get(event.id) });
  }
  return out;
}

/** "Trao đổi": what people wrote. "Trạng thái": the milestones. "Tất cả": both, plus the folded bookkeeping. */
export function filterTimeline(items: readonly TimelineItem[], filter: TimelineFilter): TimelineItem[] {
  if (filter === 'all') return [...items];
  if (filter === 'talk') return items.filter((item) => item.type === 'comment' || (item.type === 'event' && !!item.comment));
  return items.filter((item) => item.type === 'event');
}
