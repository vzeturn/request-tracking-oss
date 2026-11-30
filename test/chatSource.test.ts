import { describe, expect, it } from 'vitest';
import type { Env } from '../src/env';
import { MESSAGES_MAX, MESSAGE_CHARS_MAX, SOURCE_LIMIT_MAX, WITHHELD, chatSource } from '../src/services/chatSource';
import { createRequest } from '../src/services/requests';
import { FEATURE, PARTNER, ctxOf, testEnv } from './d1';

/** RT-0400 / RT-0398: the chat source of a request; a real person's conversation never comes back as text. */

type Raw = { prepare: (sql: string) => { run: (...a: unknown[]) => unknown } };
const raw = (env: Env): Raw => (env.DB as unknown as { raw: Raw }).raw;
const TEST_EMAIL = 'ai-shot-partner@test.rt.hubsite.example';
const REAL_EMAIL = 'nguoi.that@acme.example';
const REAL_PHRASE = 'máy in quầy spa hỏng';
const at = new Date().toISOString();

function session(env: Env, email: string, transcript: string, requestId: number | null = null, name = 'Người Thật'): number {
  const res = raw(env).prepare('INSERT INTO chat_sessions (user_email, user_name, org, transcript, draft, pending, request_id, request_created_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run(email, name, 'acme', transcript, '{"title":"BÍ MẬT"}', 'PENDING', requestId, requestId ? at : null, at, at) as { lastInsertRowid: number | bigint };
  return Number(res.lastInsertRowid);
}
function turn(env: Env, sid: number, email: string, outcome: string, model: string, cost: number): void {
  raw(env).prepare('INSERT INTO chat_turns (session_id, user_email, outcome, model, cost_usd, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(sid, email, outcome, model, cost, at);
}
const msgs = (...t: string[]) => JSON.stringify(t.map((text, i) => ({ role: i % 2 ? 'assistant' : 'user', text })));
const ok = async (env: Env, args: Partial<{ id: number | null; sessionId: number | null; limit: number }>) => {
  const hit = await chatSource(env, { id: null, sessionId: null, limit: 10, ...args });
  if (!hit.found) throw new Error('not found');
  return hit.body as Record<string, any>;
};

describe('chat_source service', () => {
  it('test account: redacted, clipped transcript', async () => {
    const env = testEnv();
    const sid = session(env, TEST_EMAIL, msgs(`token sk-ant-api03-${'a'.repeat(40)} ${'x'.repeat(900)}`, 'ok'));
    const body = await ok(env, { sessionId: sid });
    const s = body.session;
    expect(s.test_account).toBe(true);
    expect(s.account).toBe(TEST_EMAIL);
    expect(s.transcript).toHaveLength(2);
    expect(s.transcript[0].text.length).toBeLessThanOrEqual(MESSAGE_CHARS_MAX);
    expect(JSON.stringify(s)).not.toContain('a'.repeat(40));
  });

  it('test account: at most 40 messages', async () => {
    const env = testEnv();
    const sid = session(env, TEST_EMAIL, msgs(...Array.from({ length: 60 }, (_, i) => `m${i}`)));
    expect((await ok(env, { sessionId: sid })).session.transcript).toHaveLength(MESSAGES_MAX);
  });

  it('real person: no text, e-mail, name, draft or pending', async () => {
    const env = testEnv();
    const sid = session(env, REAL_EMAIL, msgs(REAL_PHRASE, 'đã rõ'));
    turn(env, sid, REAL_EMAIL, 'ok', 'm1', 0.01);
    const body = await ok(env, { sessionId: sid });
    expect(body.session.transcript).toBe(WITHHELD);
    expect(body.session.messages).toBe(2);
    expect(body.session.account).toBeNull();
    const text = JSON.stringify(body);
    for (const secret of [REAL_EMAIL, REAL_PHRASE, 'Người Thật', 'BÍ MẬT', 'PENDING']) expect(text).not.toContain(secret);
    const listed = JSON.stringify(await ok(env, {}));
    for (const secret of [REAL_EMAIL, REAL_PHRASE, 'Người Thật']) expect(listed).not.toContain(secret);
  });

  it('request mode with and without chat origin; unknown request', async () => {
    const env = testEnv();
    const ctx = ctxOf(env, PARTNER);
    const chat = await createRequest(ctx, FEATURE);
    const plain = await createRequest(ctx, FEATURE);
    const sid = session(env, REAL_EMAIL, msgs('a', 'b'), chat.id);
    raw(env).prepare("INSERT INTO events (request_id, actor, actor_kind, kind, detail, created_at) VALUES (?, 'x', 'partner', 'created_via_chat', 'd', ?)").run(chat.id, at);
    const a = await ok(env, { id: chat.id });
    expect(a.created_via_chat).toBe(true);
    expect(a.created_via_chat_event).toMatchObject({ actor_kind: 'partner' });
    expect(a.sessions.map((s: any) => s.session_id)).toEqual([sid]);
    expect(a.sessions[0].request).toMatch(/^RT-/);
    const b = await ok(env, { id: plain.id });
    expect(b).toMatchObject({ created_via_chat: false, sessions: [], created_via_chat_event: null });
    expect((await chatSource(env, { id: 99999, sessionId: null, limit: 10 })).found).toBe(false);
    expect((await chatSource(env, { id: null, sessionId: 99999, limit: 10 })).found).toBe(false);
  });

  it('sums cost, counts outcomes, lists models', async () => {
    const env = testEnv();
    const sid = session(env, REAL_EMAIL, '[]');
    turn(env, sid, REAL_EMAIL, 'ok', 'model-a', 0.01);
    turn(env, sid, REAL_EMAIL, 'ok', 'model-b', 0.02);
    turn(env, sid, REAL_EMAIL, 'refused', '', 0);
    const s = (await ok(env, { sessionId: sid })).session;
    expect(s.turns).toEqual({ total: 3, by_outcome: { ok: 2, refused: 1 } });
    expect(s.models).toEqual(['model-a', 'model-b']);
    expect(s.cost_usd).toBeCloseTo(0.03, 6);
  });

  it('list mode is capped and carries 7-day totals', async () => {
    const env = testEnv();
    for (let i = 0; i < 25; i += 1) turn(env, session(env, REAL_EMAIL, '[]'), REAL_EMAIL, 'ok', 'm', 0.01);
    const body = await ok(env, { limit: 3 });
    expect(body.sessions).toHaveLength(3);
    expect(body.last_7_days).toMatchObject({ sessions: 25, turns: 25 });
    expect(body.last_7_days.cost_usd).toBeCloseTo(0.25, 6);
    expect((await ok(env, { limit: SOURCE_LIMIT_MAX })).sessions).toHaveLength(SOURCE_LIMIT_MAX);
  });

  it('unreadable transcript: warning and flag, no throw', async () => {
    const env = testEnv();
    const sid = session(env, TEST_EMAIL, '{not json');
    const s = (await ok(env, { sessionId: sid })).session;
    expect(s.transcript_unreadable).toBe(true);
    expect(s.transcript).toBeUndefined();
  });
});
