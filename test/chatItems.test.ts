import { describe, expect, it } from 'vitest';
import type { ChatDraftView, ChatRequestRef } from '../web/src/api';
import {
  LEGACY_KEY, TURN_LIMITS, createdRefs, draftsAfterCreate, draftsOf, mergeRequests, panelItems, readyDrafts, splitTurnFiles,
} from '../web/src/pages/chat/items';

// RT-1690: one conversation, several requests. The panel's rows and the fall-backs for a server without drafts[] / requests[].
const draft = (key: string, over: Partial<ChatDraftView> = {}): ChatDraftView =>
  ({ key, draft: { title: `Việc ${key}`, project_id: 'pad-order' }, ready: false, gaps: {}, request: null, ...over });
const ref = (id: number, over: Partial<ChatRequestRef> = {}): ChatRequestRef =>
  ({ id, code: `RT-${String(id).padStart(4, '0')}`, title: `Yêu cầu ${id}`, status: 'submitted', project_id: 'pad-order', ...over });

describe('chat panel items', () => {
  it('lists drafts in order, shows a created draft as its request and appends requests no draft points to', () => {
    const items = panelItems([draft('a', { request: { id: 7, code: 'RT-0007' } }), draft('b', { ready: true })], [ref(7), ref(9)]);
    expect(items.map((item) => [item.id, item.kind])).toEqual([['r:7', 'request'], ['d:b', 'draft'], ['r:9', 'request']]);
    expect(items[0]).toMatchObject({ ref: { title: 'Yêu cầu 7', status: 'submitted' } });
  });

  it('builds the request row from the draft when the server has not listed the request yet', () => {
    const [item] = panelItems([draft('a', { request: { id: 3, code: 'RT-0003' } })], []);
    expect(item).toMatchObject({ kind: 'request', ref: { id: 3, code: 'RT-0003', title: 'Việc a', status: '', project_id: 'pad-order' } });
  });

  it('takes drafts[] as sent, and without it keeps created drafts and adds the legacy draft', () => {
    const sent = [draft('x')];
    expect(draftsOf({ drafts: sent, draft: null, ready: false, gaps: {} }, [draft('old')])).toBe(sent);
    const made = draft(LEGACY_KEY, { request: { id: 1, code: 'RT-0001' } });
    const next = draftsOf({ draft: { title: 'Mới' }, ready: true, gaps: {} }, [made, draft(LEGACY_KEY)]);
    expect(next).toEqual([made, { key: LEGACY_KEY, draft: { title: 'Mới' }, ready: true, gaps: {}, request: null }]);
    expect(draftsOf({ draft: null, ready: false, gaps: {} }, [made])).toEqual([made]);
  });

  it('marks the confirmed draft created when the server sends no drafts[]', () => {
    const before = [draft('a'), draft('b', { ready: true }), draft('c', { ready: true })];
    const made = { ...ref(5), extra: true };
    expect(draftsAfterCreate(before, { request: made }).map((d) => d.request?.id ?? null)).toEqual([null, 5, null]);
    expect(draftsAfterCreate(before, { request: made }, 'c').map((d) => d.request?.id ?? null)).toEqual([null, null, 5]);
    expect(draftsAfterCreate(before, { request: null })).toBe(before);
    const sent = [draft('z')];
    expect(draftsAfterCreate(before, { drafts: sent, request: made })).toBe(sent);
  });

  it('reads the created requests from requests[] or, without it, from the one request returned', () => {
    expect(createdRefs({ requests: [ref(1), ref(2)], request: ref(2) }).map((r) => r.id)).toEqual([1, 2]);
    expect(createdRefs({ request: ref(4) })).toEqual([ref(4)]);
    expect(createdRefs({ request: null })).toEqual([]);
  });

  it('merges requests by id and counts only ready drafts not created yet', () => {
    expect(mergeRequests([ref(1), ref(2)], [ref(2, { status: 'approved' }), ref(3)]).map((r) => `${r.id}:${r.status}`))
      .toEqual(['1:submitted', '2:approved', '3:submitted']);
    expect(readyDrafts([draft('a', { ready: true }), draft('b'), draft('c', { ready: true, request: { id: 1, code: 'RT-0001' } })]).map((d) => d.key)).toEqual(['a']);
  });
});

describe('files of a chat turn', () => {
  const EXT = ['pdf', 'docx', 'png'];
  const file = (name: string, size = 1000) => ({ name, size });

  it('sends what the assistant can read and only names the rest', () => {
    const out = splitTurnFiles([file('a.PDF'), file('b.zip'), file('c.png'), file('khong-duoi')], EXT);
    expect(out.send.map((f) => f.name)).toEqual(['a.PDF', 'c.png']);
    expect(out.nameOnly.map((f) => f.name)).toEqual(['b.zip', 'khong-duoi']);
  });

  it('keeps to the count, per-file and total limits of the analysis', () => {
    const many = Array.from({ length: 7 }, (_, i) => file(`f${i}.pdf`));
    expect(splitTurnFiles(many, EXT).send).toHaveLength(TURN_LIMITS.files);
    expect(splitTurnFiles([file('big.pdf', TURN_LIMITS.fileBytes + 1)], EXT).send).toEqual([]);
    const heavy = [file('a.pdf', 12 * 1024 * 1024), file('b.pdf', 12 * 1024 * 1024), file('c.png', 1024)];
    expect(splitTurnFiles(heavy, EXT).send.map((f) => f.name)).toEqual(['a.pdf', 'c.png']);
  });
});
