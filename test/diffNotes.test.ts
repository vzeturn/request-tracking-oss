import { describe, expect, it } from 'vitest';
import worker from '../src/index';
import type { Env } from '../src/env';
import {
  DIFF_NOTES_KEY, addNote, attachDiff, composeReworkBrief, diffNotesActive, listDiffNotes, noteFate, parseUnifiedDiff,
  resolveNote, sendNotes,
} from '../src/services/diffNotes';
import { AGENT, OWNER, PARTNER, ctxOf, testEnv } from './d1';

/** RT-1535 (Orca F1): line notes on a delivered diff, sent back to the agent as one rework brief. */

const FIRST = [
  'diff --git a/src/a.ts b/src/a.ts',
  '--- a/src/a.ts',
  '+++ b/src/a.ts',
  '@@ -1,3 +1,4 @@',
  ' const a = 1;',
  '-const b = 2;',
  '+const b = 3;',
  '+const c = 4;',
  ' export { a };',
  'diff --git a/web/b.tsx b/web/b.tsx',
  '--- a/web/b.tsx',
  '+++ b/web/b.tsx',
  '@@ -10,2 +10,3 @@',
  ' line ten',
  '+line added',
  ' line eleven',
].join('\n');

/** The next delivery: drops line 3 of a.ts outright and rewrites line 11 of b.tsx. */
const SECOND = [
  '--- a/src/a.ts',
  '+++ b/src/a.ts',
  '@@ -2,2 +2,1 @@',
  ' const b = 3;',
  '-const c = 4;',
  '--- a/web/b.tsx',
  '+++ b/web/b.tsx',
  '@@ -11,1 +11,1 @@',
  '-line added',
  '+line changed',
].join('\n');

const raw = (env: Env) => (env.DB as unknown as { raw: { exec: (sql: string) => void } }).raw;

function flag(env: Env, until: string) {
  raw(env).exec(`INSERT INTO settings (key, value, updated_at) VALUES ('${DIFF_NOTES_KEY}', '${until}', '2026-11-28T00:00:00Z')`);
}

/** A delivered request of the Acme project with its deliver event; returns that event's id (the delivery id). */
function delivered(env: Env, id = 1): number {
  raw(env).exec(`INSERT INTO requests (id, project_id, type, title, priority, description, status, requester_email, requester_name,
    solution, result, delivered_at, created_at, updated_at) VALUES (${id}, 'pad-order', 'feature', 'Việc số ${id}', 'normal',
    'Mô tả đủ dài cho yêu cầu', 'delivered', 'an@acme.example', 'An', 'Giải pháp đủ dài', 'Kết quả đủ dài',
    '2026-11-27T00:00:00.000Z', '2026-11-20T00:00:00.000Z', '2026-11-27T00:00:00.000Z')`);
  return nextDelivery(env, id);
}

function nextDelivery(env: Env, id: number): number {
  raw(env).exec(`INSERT INTO events (request_id, actor, actor_kind, kind, detail, created_at)
    VALUES (${id}, 'AI (iMac)', 'agent', 'action:deliver', 'Đang làm → Đã bàn giao', '2026-11-27T00:00:00.000Z')`);
  return Number((raw(env) as unknown as { prepare: (s: string) => { get: () => { id: number } } })
    .prepare(`SELECT MAX(id) AS id FROM events WHERE request_id = ${id} AND kind = 'action:deliver'`).get().id);
}

async function setup() {
  const env = testEnv();
  flag(env, '2099-01-01T00:00:00Z');
  const deliveryId = delivered(env);
  await attachDiff(ctxOf(env, AGENT), 1, FIRST);
  return { env, deliveryId };
}

describe('diff parsing and note fate', () => {
  it('numbers old and new lines of a unified diff per file', () => {
    const files = parseUnifiedDiff(FIRST);
    expect(files.map((f) => f.path)).toEqual(['src/a.ts', 'web/b.tsx']);
    const a = files[0]!.lines.filter((l) => l.kind !== 'hunk');
    expect(a.map((l) => [l.kind, l.old, l.new])).toEqual([
      ['ctx', 1, 1], ['del', 2, null], ['add', null, 2], ['add', null, 3], ['ctx', 3, 4],
    ]);
  });

  it('note_on_removed_line_is_outdated', () => {
    const later = parseUnifiedDiff(SECOND);
    expect(noteFate({ file: 'src/a.ts', line: 3, side: 'new' }, later)).toBe('outdated');
    expect(noteFate({ file: 'web/b.tsx', line: 11, side: 'new' }, later)).toBe('resolved');
    expect(noteFate({ file: 'src/a.ts', line: 2, side: 'new' }, later)).toBe('open');
    expect(noteFate({ file: 'src/other.ts', line: 2, side: 'new' }, later)).toBe('open');
  });

  it('reads the flag as an expiry instant: none or past is off', () => {
    const now = Date.parse('2026-11-28T00:00:00Z');
    expect(diffNotesActive('', now)).toBe(false);
    expect(diffNotesActive('on', now)).toBe(false);
    expect(diffNotesActive('2026-11-27T00:00:00Z', now)).toBe(false);
    expect(diffNotesActive('2026-12-31T00:00:00Z', now)).toBe(true);
  });
});

describe('diff notes service', () => {
  it('composeReworkBrief_groups_by_file_and_skips_resolved', async () => {
    const { env, deliveryId } = await setup();
    const owner = ctxOf(env, OWNER);
    await addNote(owner, { requestId: 1, deliveryId, file: 'src/a.ts', line: 3, side: 'new', body: 'Đặt tên c rõ hơn' });
    await addNote(owner, { requestId: 1, deliveryId, file: 'web/b.tsx', line: 11, side: 'new', body: 'Bỏ dòng này' });
    await addNote(owner, { requestId: 1, deliveryId, file: 'src/a.ts', line: 2, side: 'new', body: 'b phải giữ là 2' });
    const done = await addNote(owner, { requestId: 1, deliveryId, file: 'web/b.tsx', line: 10, side: 'new', body: 'Đã ổn, bỏ qua' });
    await resolveNote(owner, 1, done.id);

    const brief = await composeReworkBrief(env, 1);
    expect(brief.match(/### src\/a\.ts/g)).toHaveLength(1);
    expect(brief.match(/### web\/b\.tsx/g)).toHaveLength(1);
    // Within a file the notes follow the line order, whatever order they were written in.
    expect(brief.indexOf('b phải giữ là 2')).toBeLessThan(brief.indexOf('Đặt tên c rõ hơn'));
    expect(brief).toContain('Bỏ dòng này');
    expect(brief).not.toContain('Đã ổn, bỏ qua');
  });

  it('keeps a note on a line the next delivery removed as outdated, and resolves one on a rewritten line', async () => {
    const { env, deliveryId } = await setup();
    const owner = ctxOf(env, OWNER);
    await addNote(owner, { requestId: 1, deliveryId, file: 'src/a.ts', line: 3, side: 'new', body: 'Đặt tên c rõ hơn' });
    await addNote(owner, { requestId: 1, deliveryId, file: 'web/b.tsx', line: 11, side: 'new', body: 'Bỏ dòng này' });
    await addNote(owner, { requestId: 1, deliveryId, file: 'src/a.ts', line: 2, side: 'new', body: 'b phải giữ là 2' });
    nextDelivery(env, 1);
    await attachDiff(ctxOf(env, AGENT), 1, SECOND);

    const view = await listDiffNotes(owner, 1);
    const state = Object.fromEntries(view.notes.map((n) => [n.body, n.state]));
    expect(state).toEqual({ 'Đặt tên c rõ hơn': 'outdated', 'Bỏ dòng này': 'resolved', 'b phải giữ là 2': 'open' });
    expect(view.files.map((f) => f.path)).toEqual(['src/a.ts', 'web/b.tsx']);
  });

  it('sends the open notes as one reopen comment and does not send them twice', async () => {
    const { env, deliveryId } = await setup();
    const partner = ctxOf(env, PARTNER);
    await addNote(partner, { requestId: 1, deliveryId, file: 'src/a.ts', line: 3, side: 'new', body: 'Đặt tên c rõ hơn' });

    const detail = await sendNotes(partner, 1);
    expect(detail.status).toBe('in_progress');
    expect(detail.comments.at(-1)?.body).toContain('Đặt tên c rõ hơn');
    expect((await listDiffNotes(partner, 1)).notes[0]!.state).toBe('sent');
    await expect(sendNotes(partner, 1)).rejects.toMatchObject({ code: 'INVALID' });
  });

  it('gives the notes back when the reopen is refused', async () => {
    const { env, deliveryId } = await setup();
    await addNote(ctxOf(env, OWNER), { requestId: 1, deliveryId, file: 'src/a.ts', line: 3, side: 'new', body: 'Đặt tên c rõ hơn' });
    // An agent may not reopen a delivery: the claim on the notes is undone.
    await expect(sendNotes(ctxOf(env, AGENT), 1)).rejects.toMatchObject({ status: 403 });
    expect(await composeReworkBrief(env, 1)).toContain('Đặt tên c rõ hơn');
  });

  it('refuses a note on a line that is not in the delivered diff, or on an older delivery', async () => {
    const { env, deliveryId } = await setup();
    const owner = ctxOf(env, OWNER);
    await expect(addNote(owner, { requestId: 1, deliveryId, file: 'src/a.ts', line: 40, side: 'new', body: 'x' }))
      .rejects.toMatchObject({ code: 'INVALID' });
    await expect(addNote(owner, { requestId: 1, deliveryId, file: 'src/a.ts', line: 3, side: 'new', body: '  ' }))
      .rejects.toMatchObject({ code: 'INVALID' });
    nextDelivery(env, 1);
    await expect(addNote(owner, { requestId: 1, deliveryId, file: 'src/a.ts', line: 3, side: 'new', body: 'Muộn' }))
      .rejects.toMatchObject({ code: 'INVALID' });
  });

  it('is hidden and refuses writes while the flag is off or expired', async () => {
    const env = testEnv();
    flag(env, '2026-01-01T00:00:00Z');
    const deliveryId = delivered(env);
    expect(await listDiffNotes(ctxOf(env, OWNER), 1)).toMatchObject({ enabled: false, notes: [], files: [] });
    await expect(attachDiff(ctxOf(env, AGENT), 1, FIRST)).rejects.toMatchObject({ code: 'FEATURE_OFF' });
    await expect(addNote(ctxOf(env, OWNER), { requestId: 1, deliveryId, file: 'src/a.ts', line: 3, side: 'new', body: 'x' }))
      .rejects.toMatchObject({ code: 'FEATURE_OFF' });
  });

  it('lets only staff attach the diff and masks key-shaped text in it', async () => {
    const env = testEnv();
    flag(env, '2099-01-01T00:00:00Z');
    delivered(env);
    await expect(attachDiff(ctxOf(env, PARTNER), 1, FIRST)).rejects.toMatchObject({ status: 403 });
    await attachDiff(ctxOf(env, AGENT), 1, FIRST.replace('const c = 4;', 'const token = "sk-abcdefghijklmnop";'));
    const view = await listDiffNotes(ctxOf(env, OWNER), 1);
    expect(JSON.stringify(view.files)).not.toContain('sk-abcdefghijklmnop');
  });
});

describe('diff notes api', () => {
  const exec = { waitUntil: (work: Promise<unknown>) => { void work.catch(() => undefined); }, passThroughOnException() {} };
  const call = (env: unknown, path: string, init: RequestInit = {}) =>
    (worker as { fetch: (r: Request, e: unknown, c: unknown) => Promise<Response> }).fetch(new Request(`https://rt.test${path}`, init), env, exec);
  const send = (method: string, payload?: unknown): RequestInit => ({
    method, headers: { 'Content-Type': 'application/json' }, body: payload === undefined ? undefined : JSON.stringify(payload),
  });

  it('attaches a diff, adds a note and sends it over /api/requests/:id/diff-notes', async () => {
    const env = testEnv({ ENVIRONMENT: 'dev', DEV_USER_EMAIL: 'owner@example.com' } as never);
    flag(env, '2099-01-01T00:00:00Z');
    const deliveryId = delivered(env);
    expect((await call(env, '/api/requests/1/diff-notes/diff', send('PUT', { diff: FIRST }))).status).toBe(200);
    const added = await call(env, '/api/requests/1/diff-notes', send('POST', { delivery_id: deliveryId, file: 'src/a.ts', line: 3, side: 'new', body: 'Đặt tên c rõ hơn' }));
    expect(added.status).toBe(201);
    const view = await (await call(env, '/api/requests/1/diff-notes')).json() as { enabled: boolean; can_send: boolean; notes: unknown[] };
    expect(view).toMatchObject({ enabled: true, can_send: true });
    expect(view.notes).toHaveLength(1);
    const sent = await (await call(env, '/api/requests/1/diff-notes/send', send('POST'))).json() as { status: string };
    expect(sent.status).toBe('in_progress');
    expect((await call(env, '/api/requests/x/diff-notes')).status).toBe(400);
  });
});
