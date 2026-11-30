import { describe, expect, it } from 'vitest';
import worker from '../src/index';
import type { Env } from '../src/env';
import { callInspectTool } from '../src/mcp/inspect';
import { createRequest } from '../src/services/requests';
import { SAMPLE_REQUEST, fakeMicScript, type VoiceCapture } from '../src/services/voiceShot';
import { FEATURE, PARTNER, ctxOf, testEnv } from './d1';

/** RT-0282: /voice screenshots per role and state for the acceptance check, synthetic microphone, scoped session. */

const exec = { waitUntil: (work: Promise<unknown>) => { void work.catch(() => undefined); }, passThroughOnException() {} };
const call = (env: Env, path: string, cookie: string, init: RequestInit = {}) =>
  (worker as { fetch: (r: Request, e: unknown, c: unknown) => Promise<Response> }).fetch(
    new Request(`https://rt.test${path}`, { ...init, headers: { Cookie: cookie, ...(init.headers ?? {}) } }), env, exec);
type Raw = { prepare: (sql: string) => { all: (...a: unknown[]) => unknown[] } };
const raw = (env: Env): Raw => (env.DB as unknown as { raw: Raw }).raw;
type Block = { type: string; text?: string; data?: string; mimeType?: string };
const blocks = (result: unknown): Block[] => (result as { content: Block[] }).content;
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1]);
const SEEN = { status: 'Bấm micro', heard: '', log_tail: '', confirm_card: false, error: '', calls: [] };

describe('voice screenshots (RT-0282)', () => {
  it('opens /voice as the role test account; the session may run an intake turn but nothing else, and is revoked', async () => {
    const env = testEnv({ AI: { run: async () => ({ text: '' }) } } as Partial<Env>);
    const own = await createRequest(ctxOf(env, PARTNER), FEATURE);
    const seen: Record<string, unknown> = {};
    const capture: VoiceCapture = async (url, cookie, viewport, state, text) => {
      const jar = `${cookie.name}=${cookie.value}`;
      Object.assign(seen, { url, viewport, state, text, jar });
      seen.me = (await call(env, '/api/me', jar)).status;
      seen.transcribe = (await call(env, '/api/intake/transcribe', jar, { method: 'POST', headers: { 'Content-Type': 'audio/wav' }, body: new Uint8Array(4000) })).status;
      seen.create = (await call(env, '/api/requests', jar, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(FEATURE) })).status;
      return { png: PNG, seen: { ...SEEN, status: `state ${state}` } };
    };
    const result = blocks(await callInspectTool(env, 'voice_screenshot', { id: `RT-${own.id}`, role: 'partner', state: 'transcribe' }, undefined, capture));
    expect(result[1]).toMatchObject({ type: 'image', mimeType: 'image/png' });
    expect(JSON.parse(result[0]!.text!)).toMatchObject({ role: 'partner', state: 'transcribe', page: 'https://rt.test/voice', seen: { status: 'state transcribe' } });
    expect(seen).toMatchObject({ url: 'https://rt.test/voice', state: 'transcribe', text: SAMPLE_REQUEST, me: 200, transcribe: 200, create: 403 });
    expect((await call(env, '/api/me', String(seen.jar))).status).toBe(401);
    expect(raw(env).prepare("SELECT tool, attachment_id FROM inspect_reads WHERE tool = 'voice_screenshot'").all())
      .toEqual([{ tool: 'voice_screenshot', attachment_id: 'partner:transcribe' }]);
  });

  it('refuses bad arguments and reports a failed capture without leaving a session open', async () => {
    const env = testEnv();
    const own = await createRequest(ctxOf(env, PARTNER), FEATURE);
    const text = async (args: Record<string, unknown>, capture?: VoiceCapture) =>
      JSON.parse(blocks(await callInspectTool(env, 'voice_screenshot', args, undefined, capture))[0]!.text!);
    expect(await text({ id: String(own.id), role: 'owner', state: 'dancing' })).toMatchObject({ code: 'INVALID' });
    expect(await text({ id: String(own.id), role: 'owner', state: 'idle' })).toMatchObject({ code: 'UNAVAILABLE' });
    expect(await text({ id: String(own.id), role: 'owner', state: 'idle' }, async () => { throw new Error('timeout'); })).toMatchObject({ code: 'CAPTURE_FAILED' });
    expect(raw(env).prepare('SELECT COUNT(*) AS n FROM sessions WHERE scope_request_id IS NOT NULL AND revoked_at IS NULL').all()).toEqual([{ n: 0 }]);
  });

  it('builds a synthetic microphone that ends in silence and turns live dictation off', () => {
    const script = fakeMicScript(2);
    expect(script).toContain('getUserMedia');
    expect(script).toContain('webkitSpeechRecognition = undefined');
    expect(script).toContain('const bursts = 2;');
    expect(fakeMicScript(999)).toContain('const bursts = 30;');
  });
});
