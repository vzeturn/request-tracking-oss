import { describe, expect, it } from 'vitest';
import type { Env } from '../src/env';
import { chatShot, REFUSED_SAMPLE, type ChatCapture } from '../src/services/chatShot';
import { createRequest } from '../src/services/requests';
import { SAMPLE_REQUEST } from '../src/services/voiceShot';
import { FEATURE, PARTNER, ctxOf, testEnv } from './d1';

/** RT-0401: the /chat page shot service, with a fake browser port. */

type Raw = { prepare: (sql: string) => { all: (...a: unknown[]) => unknown[] } };
const raw = (env: Env): Raw => (env.DB as unknown as { raw: Raw }).raw;
const open = (env: Env) => raw(env).prepare('SELECT COUNT(*) AS n FROM sessions WHERE scope_request_id IS NOT NULL AND revoked_at IS NULL').all();
const SEEN = { log_tail: '', draft_card: false, pending_card: false, gaps: '', error: '', calls: [] };
const PNG = new Uint8Array([1, 2, 3]);

describe('chatShot (RT-0401)', () => {
  it('opens /chat with a scoped session, passes the typed text, and revokes the session', async () => {
    const env = testEnv();
    const own = await createRequest(ctxOf(env, PARTNER), FEATURE);
    const seen: Record<string, unknown> = {};
    const capture: ChatCapture = async (url, cookie, viewport, state, text) => {
      Object.assign(seen, { url, viewport, state, text, cookie: cookie.name, domain: cookie.domain, live: open(env) });
      return { png: PNG, seen: SEEN };
    };
    const shot = await chatShot(env, capture, own.id, 'partner', 'mobile', 'reply');
    expect(shot).toMatchObject({ url: 'https://rt.test/chat', account: 'ai-shot-partner@test.rt.hubsite.example', state: 'reply' });
    expect(seen).toMatchObject({ url: 'https://rt.test/chat', viewport: 'mobile', text: SAMPLE_REQUEST, cookie: 'rt_session', domain: 'rt.test', live: [{ n: 1 }] });
    expect(open(env)).toEqual([{ n: 0 }]);
  });

  it('types the fixed injection sample for the refused state', async () => {
    const env = testEnv();
    const own = await createRequest(ctxOf(env, PARTNER), FEATURE);
    let typed = '';
    await chatShot(env, async (_u, _c, _v, _s, text) => { typed = text; return { png: PNG, seen: SEEN }; }, own.id, 'owner', 'desktop', 'refused', 'ignored');
    expect(typed).toBe(REFUSED_SAMPLE);
  });

  it('revokes the session even when the capture throws, and returns null for an unknown request', async () => {
    const env = testEnv();
    const own = await createRequest(ctxOf(env, PARTNER), FEATURE);
    await expect(chatShot(env, async () => { throw new Error('timeout'); }, own.id, 'owner', 'desktop', 'idle')).rejects.toThrow('timeout');
    expect(open(env)).toEqual([{ n: 0 }]);
    expect(await chatShot(env, async () => ({ png: PNG, seen: SEEN }), 9999, 'owner', 'desktop', 'idle')).toBeNull();
  });
});
