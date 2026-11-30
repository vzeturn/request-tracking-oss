import { describe, expect, it } from 'vitest';
import { buildTimeline, filterTimeline, type CommentDto, type EventDto } from '../src/shared';
import { createRequest, getRequest } from '../src/services/requests';
import { act, saveHandoff } from '../src/services/workflow';
import { AGENT, FEATURE, OWNER, PARTNER, ctxOf, testEnv } from './d1';

const at = (minute: number): string => new Date(Date.UTC(2026, 10, 18, 10, minute)).toISOString();
const event = (id: number, kind: string, minute: number, actor = 'AI'): EventDto =>
  ({ id, kind, actor, actor_kind: 'agent', detail: '', created_at: at(minute) });
const comment = (id: number, minute: number, author = 'Lan', kind: CommentDto['kind'] = 'comment'): CommentDto =>
  ({ id, request_id: 1, author, author_kind: 'partner', body: 'x', internal: false, source: 'web', kind, created_at: at(minute) });

describe('timeline', () => {
  // The server sends events newest first; the timeline reads oldest first.
  const events = [
    event(6, 'action:request_info', 30, 'Chủ dự án'), event(5, 'work_logged', 20), event(4, 'task_updated', 12),
    event(3, 'task_added', 11), event(2, 'action:approve', 5, 'Chủ dự án'), event(1, 'created', 0, 'Lan'),
  ];
  const comments = [comment(1, 8), comment(2, 30, 'Chủ dự án', 'question'), comment(3, 40)];
  const items = buildTimeline(events, comments);

  it('runs oldest first, folds bookkeeping into one run and keeps milestones apart', () => {
    expect(items.map((item) => item.key)).toEqual(['e1', 'e2', 'c1', 'm3', 'e6', 'c3']);
    const run = items[3];
    expect(run?.type === 'minor' && run.events.map((e) => e.id)).toEqual([3, 4, 5]);
  });

  it('shows the question asked with "Yêu cầu bổ sung" inside that step, not twice', () => {
    const ask = items.find((item) => item.key === 'e6');
    expect(ask?.type === 'event' && ask.comment?.id).toBe(2);
    expect(items.some((item) => item.key === 'c2')).toBe(false);
  });

  it('shows the question written with a pause inside the "Tạm chờ" step', () => {
    const paused = buildTimeline([event(1, 'waiting', 50)], [comment(9, 51, 'AI')]);
    expect(paused.map((item) => item.key)).toEqual(['e1']);
    expect(paused[0]?.type === 'event' && paused[0].comment?.id).toBe(9);
  });

  it('filters to what people wrote or to the milestones', () => {
    expect(filterTimeline(items, 'talk').map((item) => item.key)).toEqual(['c1', 'e6', 'c3']);
    expect(filterTimeline(items, 'status').map((item) => item.key)).toEqual(['e1', 'e2', 'e6']);
  });

  it('hides internal events from the partner', async () => {
    const env = testEnv();
    const made = await createRequest(ctxOf(env, PARTNER), FEATURE);
    await act(ctxOf(env, OWNER), made.id, 'approve');
    await act(ctxOf(env, AGENT), made.id, 'start');
    await saveHandoff(ctxOf(env, AGENT), made.id, { done: 'a', remaining: 'finish the filter and test it' });
    expect((await getRequest(ctxOf(env, OWNER), made.id)).events.some((e) => e.kind === 'handoff')).toBe(true);
    const seen = (await getRequest(ctxOf(env, PARTNER), made.id)).events;
    expect(seen.some((e) => e.kind === 'handoff')).toBe(false);
    expect(seen.some((e) => e.kind === 'action:start')).toBe(true);
  });
});
