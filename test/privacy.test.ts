import { describe, expect, it } from 'vitest';
import { createRequest } from '../src/services/requests';
import { addComment } from '../src/services/workflow';
import { closePrivacyRequest, exportResponse, listPrivacyRequests, myData, requestDeletion } from '../src/services/privacy';
import { AGENT, FEATURE, OTHER_PARTNER, OWNER, PARTNER, ctxOf, testEnv } from './d1';

async function seeded() {
  const env = testEnv();
  const raw = (env.DB as unknown as { raw: { exec: (sql: string) => void } }).raw;
  raw.exec(`INSERT INTO users (email, name, org, role, active, created_at) VALUES
    ('an@acme.example', 'An (Acme)', 'acme', 'partner', 1, '2026-11-01T00:00:00.000Z'),
    ('binh@acme.example', 'Bình (Acme)', 'acme', 'partner', 1, '2026-11-01T00:00:00.000Z');
    INSERT INTO sessions (token_hash, email, kind, label, created_at, expires_at, last_seen_at)
    VALUES ('SECRETHASH', 'an@acme.example', 'login', 'Safari', '2026-11-02T00:00:00.000Z', '2026-12-02T00:00:00.000Z', '2026-11-03T00:00:00.000Z');`);
  const mine = await createRequest(ctxOf(env, PARTNER), { ...FEATURE, title: 'Yêu cầu của An' });
  const theirs = await createRequest(ctxOf(env, OTHER_PARTNER), { ...FEATURE, title: 'Yêu cầu của Bình' });
  await addComment(ctxOf(env, PARTNER), mine.id, { body: 'Bình luận của An' });
  await addComment(ctxOf(env, OTHER_PARTNER), theirs.id, { body: 'Bình luận của Bình' });
  return env;
}

describe('my data', () => {
  it('returns only the signed-in person data and never a token or hash', async () => {
    const env = await seeded();
    const data = await myData(ctxOf(env, PARTNER));
    expect(data.user).toMatchObject({ email: 'an@acme.example', name: 'An (Acme)', role: 'partner' });
    expect(data.requests.map((r) => r.title)).toEqual(['Yêu cầu của An']);
    expect(data.comments.map((c) => c.body)).toEqual(['Bình luận của An']);
    expect(data.sessions).toHaveLength(1);
    const text = JSON.stringify(data);
    expect(text).not.toContain('SECRETHASH');
    expect(text).not.toMatch(/token|hash/i);
    expect(text).not.toContain('Yêu cầu của Bình');
    expect(text).not.toContain('Bình luận của Bình');
  });

  it('includes the person\'s own chat conversations and no one else\'s', async () => {
    const env = await seeded();
    const raw = (env.DB as unknown as { raw: { exec: (sql: string) => void } }).raw;
    raw.exec(`INSERT INTO chat_sessions (user_email, transcript, content_hash, created_at, updated_at) VALUES
      ('an@acme.example', '[{"role":"user","text":"máy in của An hỏng"}]', 'abc', '2026-11-20T00:00:00.000Z', '2026-11-20T00:00:00.000Z'),
      ('binh@acme.example', '[{"role":"user","text":"máy in của Bình hỏng"}]', '', '2026-11-20T00:00:00.000Z', '2026-11-20T00:00:00.000Z')`);
    const data = await myData(ctxOf(env, PARTNER));
    expect(data.chat_sessions).toEqual([
      { id: expect.any(Number), created_at: '2026-11-20T00:00:00.000Z', request_id: null, transcript: [{ role: 'user', text: 'máy in của An hỏng' }] },
    ]);
    expect(JSON.stringify(data)).not.toContain('máy in của Bình');
    expect(JSON.stringify(data)).not.toMatch(/hash/i);
  });

  it('omits comments when another account shares the display name', async () => {
    const env = await seeded();
    (env.DB as unknown as { raw: { exec: (sql: string) => void } }).raw.exec(
      `INSERT INTO users (email, name, org, role, active, created_at) VALUES ('an2@khac.vn', 'An (Acme)', 'khac', 'partner', 1, '2026-11-01T00:00:00.000Z')`);
    const data = await myData(ctxOf(env, PARTNER));
    expect(data.comments).toEqual([]);
    expect(data.comments_note).toMatch(/cannot be attributed/);
    expect(data.requests).toHaveLength(1);
  });

  it('refuses the coding agent, which has no account', async () => {
    const env = await seeded();
    await expect(myData(ctxOf(env, AGENT))).rejects.toMatchObject({ status: 403 });
  });
});

describe('export', () => {
  it('is an attachment and is logged as an export row', async () => {
    const env = await seeded();
    const response = await exportResponse(ctxOf(env, PARTNER));
    expect(response.headers.get('content-disposition')).toMatch(/^attachment; filename="rt-my-data-\d{4}-\d{2}-\d{2}\.json"$/);
    expect((await response.json() as { user: { email: string } }).user.email).toBe('an@acme.example');
    const rows = await listPrivacyRequests(ctxOf(env, OWNER));
    expect(rows).toMatchObject([{ user_email: 'an@acme.example', kind: 'export', status: 'done' }]);
  });
});

describe('deletion request', () => {
  it('is recorded once, seen by the owner and closed with an audit trail', async () => {
    const env = await seeded();
    const first = await requestDeletion(ctxOf(env, PARTNER), { note: 'Xoá giúp tôi' });
    const again = await requestDeletion(ctxOf(env, PARTNER), {});
    expect(first.created).toBe(true);
    expect(again).toMatchObject({ created: false, request: { id: first.request.id, note: 'Xoá giúp tôi' } });
    // Nothing is erased automatically.
    expect((await myData(ctxOf(env, PARTNER))).requests).toHaveLength(1);

    const open = await listPrivacyRequests(ctxOf(env, OWNER));
    expect(open).toHaveLength(1);
    expect(open[0]).toMatchObject({ kind: 'deletion', status: 'open', closed_at: '' });

    const closed = await closePrivacyRequest(ctxOf(env, OWNER), first.request.id, { note: 'Đã xử lý' });
    expect(closed.status).toBe('done');
    expect(closed.closed_at).not.toBe('');
    expect(closed.note).toContain('Đã xử lý');
    expect((await listPrivacyRequests(ctxOf(env, OWNER)))).toHaveLength(1);
    // A new request can be filed once the old one is closed.
    expect((await requestDeletion(ctxOf(env, PARTNER), {})).created).toBe(true);
  });

  it('keeps the admin routes to the owner', async () => {
    const env = await seeded();
    const { request } = await requestDeletion(ctxOf(env, PARTNER), {});
    await expect(closePrivacyRequest(ctxOf(env, OWNER), 9999, {})).rejects.toMatchObject({ status: 404 });
    await expect(listPrivacyRequests(ctxOf(env, PARTNER))).rejects.toMatchObject({ status: 403 });
    await expect(closePrivacyRequest(ctxOf(env, PARTNER), request.id, {})).rejects.toMatchObject({ status: 403 });
  });
});
