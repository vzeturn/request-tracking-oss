import { describe, expect, it } from 'vitest';
import { safeNext } from '../src/index';
import { requesterMail } from '../src/mail/message';
import { createRequest } from '../src/services/requests';
import { act, addComment } from '../src/services/workflow';
import { levelOf } from '../src/services/notify';
import type { Actor, Env } from '../src/env';
import type { Ctx } from '../src/services/context';
import { AGENT, FEATURE, OWNER, PARTNER, testEnv } from './d1';

interface Sent { to: string; subject: string; html: string; text: string; from: { email: string; name: string } }

/** An environment with a recording mail binding, and contexts whose deferred work can be awaited. */
function mailEnv() {
  const sent: Sent[] = [];
  const env = testEnv({
    EMAIL: { send: async (message: Sent) => { sent.push(message); } } as unknown as Env['EMAIL'], EMAIL_FROM: 'rt@rt.test',
  });
  (env.DB as unknown as { raw: { exec: (sql: string) => void } }).raw.exec(
    `INSERT INTO users (email, name, org, role, active, created_at) VALUES ('an@acme.example', 'An', 'acme', 'partner', 1, '2026-11-01T00:00:00.000Z')`,
  );
  const pending: Promise<unknown>[] = [];
  const as = (actor: Actor): Ctx => ({ env, actor, defer: (work) => { pending.push(work); } });
  const settle = async () => { await Promise.all(pending.splice(0)); };
  return { env, sent, as, settle };
}

describe('requester e-mail', () => {
  it('sends no e-mail for any change: filing, decisions, waits, internal notes (owner 2026-11-23)', async () => {
    const { sent, as, settle } = mailEnv();
    const made = await createRequest(as(PARTNER), FEATURE);
    await act(as(OWNER), made.id, 'approve', { note: 'Ok.' });
    await addComment(as(OWNER), made.id, { body: 'Ghi chú nội bộ', internal: true });
    await settle();
    expect(sent).toHaveLength(0);
  });
});

describe('mail content', () => {
  it('escapes what people typed and keeps a plain-text copy', () => {
    const mail = requesterMail({
      requestId: 12, title: 'Sửa <b>phiếu</b>', status: 'needs_info', recipientName: 'An', headline: 'AI: Hỏi thêm',
      body: 'In ở máy nào? <script>alert(1)</script>', url: 'https://rt.test/r/12',
    });
    expect(mail.subject).toBe('[RT-0012] Sửa <b>phiếu</b>');
    expect(mail.html).not.toContain('<script>');
    expect(mail.html).toContain('https://rt.test/r/12');
    expect(mail.text).toContain('In ở máy nào?');
  });
});

describe('return path after sign-in', () => {
  it('accepts only a plain path on this site', () => {
    expect(safeNext('/r/12')).toBe('/r/12');
    expect(safeNext(undefined)).toBe('/');
    for (const bad of ['//evil.example', 'https://evil.example', '/r/12?x=1', '/\\evil', 'r/12']) expect(safeNext(bad)).toBe('/');
  });
});

describe('notification level', () => {
  it('grades a change by who acts and what the caller says (notification standard)', () => {
    const as = (actor: Actor) => ({ actor }) as unknown as Ctx;
    expect(levelOf(as(AGENT), { progress: true })).toBe('routine');
    expect(levelOf(as(PARTNER), {})).toBe('action');
    expect(levelOf(as(AGENT), { callOwner: true })).toBe('action');
    expect(levelOf(as(OWNER), {})).toBe('milestone');
    expect(levelOf(as(PARTNER), { level: 'routine' })).toBe('routine');
  });
});
