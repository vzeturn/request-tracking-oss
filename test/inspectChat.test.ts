import { describe, expect, it } from 'vitest';
import worker from '../src/index';
import type { Env } from '../src/env';
import { INSPECT_TOOLS, callInspectTool, handleInspect } from '../src/mcp/inspect';
import { REFUSED_SAMPLE, type ChatCapture } from '../src/services/chatShot';
import { createRequest } from '../src/services/requests';
import { FEATURE, PARTNER, ctxOf, testEnv } from './d1';

/** RT-0401: chat_screenshot, test_cases and chat_limits of the inspection console, and the capture guard for /api/chat. */

const exec = { waitUntil: (work: Promise<unknown>) => { void work.catch(() => undefined); }, passThroughOnException() {} };
const call = (env: Env, path: string, cookie: string, init: RequestInit = {}) =>
  (worker as { fetch: (r: Request, e: unknown, c: unknown) => Promise<Response> }).fetch(
    new Request(`https://rt.test${path}`, { ...init, headers: { Cookie: cookie, 'Content-Type': 'application/json', ...(init.headers ?? {}) } }), env, exec);
type Raw = { exec: (sql: string) => void; prepare: (sql: string) => { all: (...a: unknown[]) => unknown[]; get: (...a: unknown[]) => unknown } };
const raw = (env: Env): Raw => (env.DB as unknown as { raw: Raw }).raw;
type Block = { type: string; text?: string };
const blocks = (result: unknown): Block[] => (result as { content: Block[] }).content;
const body = (result: unknown) => JSON.parse(blocks(result)[0]!.text!);
const reads = (env: Env) => raw(env).prepare('SELECT request_id, tool, attachment_id FROM inspect_reads ORDER BY id').all();
const SEEN = { log_tail: '', draft_card: false, pending_card: false, gaps: '', error: '', calls: [] };

let seq = 0;
async function attach(env: Env, requestId: number, name: string, type: string, text: string, opts: { draft?: boolean; internal?: boolean } = {}): Promise<string> {
  seq += 1;
  const id = `10000000-0000-4000-8000-${String(seq).padStart(12, '0')}`;
  const key = `r/${requestId}/${id}`;
  const bytes = new TextEncoder().encode(text);
  await env.FILES.put(key, bytes.buffer.slice(0) as ArrayBuffer);
  let comment = 'NULL';
  if (opts.internal !== undefined) {
    raw(env).exec(`INSERT INTO comments (request_id, author, author_kind, body, internal, source, kind, created_at)
      VALUES (${requestId}, 'AI', 'agent', 'x', ${opts.internal ? 1 : 0}, 'mcp', 'comment', '2026-11-19T10:00:00.000Z')`);
    comment = String((raw(env).prepare('SELECT MAX(id) AS id FROM comments').get() as { id: number }).id);
  }
  raw(env).exec(`INSERT INTO attachments (id, request_id, comment_id, draft, filename, content_type, size, r2_key, uploaded_by, created_at)
    VALUES ('${id}', ${requestId}, ${comment}, ${opts.draft ? 1 : 0}, '${name}', '${type}', ${bytes.byteLength}, '${key}', 'agent:imac', '2026-11-19T10:00:00.000Z')`);
  return id;
}

const PW = JSON.stringify({ stats: {}, suites: [{ title: 'chat.spec.ts', specs: [
  { title: 'sends a turn', file: 'chat.spec.ts', tests: [{ status: 'expected' }] },
  { title: 'refuses injection', file: 'chat.spec.ts', tests: [{ status: 'unexpected' }] },
] }] });

describe('chat tools of the inspection console (RT-0401)', () => {
  it('lists the three tools', async () => {
    expect(INSPECT_TOOLS.map((t) => t.name)).toEqual(expect.arrayContaining(['chat_screenshot', 'test_cases', 'chat_limits']));
    const reply = await (await handleInspect(testEnv(), new Request('https://rt.test/inspect', { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) }))).json() as { result: { tools: { name: string }[] } };
    expect(reply.result.tools.map((t) => t.name)).toContain('chat_screenshot');
  });

  it('chat_screenshot: the capture session may post a chat turn only, never confirm or read a conversation', async () => {
    const env = testEnv();
    const own = await createRequest(ctxOf(env, PARTNER), FEATURE);
    const seen: Record<string, unknown> = {};
    const capture: ChatCapture = async (url, cookie, _v, state, text) => {
      const jar = `${cookie.name}=${cookie.value}`;
      Object.assign(seen, { url, state, text, jar });
      seen.turn = (await call(env, '/api/chat/turn', jar, { method: 'POST', body: JSON.stringify({ text }) })).status;
      const confirm = await call(env, '/api/chat/confirm', jar, { method: 'POST', body: JSON.stringify({ session_id: 1, action: 'create_request' }) });
      seen.confirm = confirm.status;
      seen.confirmCode = ((await confirm.json()) as { code?: string }).code;
      seen.session = (await call(env, '/api/chat/sessions/1', jar)).status;
      seen.create = (await call(env, '/api/requests', jar, { method: 'POST', body: JSON.stringify(FEATURE) })).status;
      return { png: new Uint8Array([0x89, 0x50]), seen: SEEN };
    };
    const result = blocks(await callInspectTool(env, 'chat_screenshot', { id: `RT-${own.id}`, role: 'partner', state: 'refused' }, undefined, undefined, undefined, undefined, undefined, capture));
    expect(result[1]).toMatchObject({ type: 'image', mimeType: 'image/png' });
    expect(JSON.parse(result[0]!.text!)).toMatchObject({ role: 'partner', state: 'refused', page: 'https://rt.test/chat' });
    expect(seen).toMatchObject({ url: 'https://rt.test/chat', text: REFUSED_SAMPLE, confirm: 403, confirmCode: 'CAPTURE_SCOPE', session: 403, create: 403 });
    // Past the guard: the test hub has no assistant configured, so the turn itself answers 503, not 403 CAPTURE_SCOPE.
    expect(seen.turn).toBe(503);
    expect((await call(env, '/api/me', String(seen.jar))).status).toBe(401);
    expect(raw(env).prepare("SELECT COUNT(*) AS n FROM requests").all()).toEqual([{ n: 1 }]);
    expect(reads(env)).toEqual([{ request_id: own.id, tool: 'chat_screenshot', attachment_id: 'partner:refused' }]);
  });

  it('chat_screenshot: INVALID, UNAVAILABLE, CAPTURE_FAILED, NOT_FOUND, each logged', async () => {
    const env = testEnv();
    const own = await createRequest(ctxOf(env, PARTNER), FEATURE);
    const run = async (args: Record<string, unknown>, capture?: ChatCapture) =>
      body(await callInspectTool(env, 'chat_screenshot', args, undefined, undefined, undefined, undefined, undefined, capture));
    expect(await run({ id: String(own.id), role: 'owner', state: 'dancing' })).toMatchObject({ code: 'INVALID' });
    expect(await run({ id: String(own.id), role: 'owner', state: 'idle' })).toMatchObject({ code: 'UNAVAILABLE' });
    expect(await run({ id: String(own.id), role: 'owner', state: 'idle' }, async () => { throw new Error('boom'); })).toMatchObject({ code: 'CAPTURE_FAILED' });
    expect(await run({ id: '9999', role: 'owner', state: 'idle' }, async () => ({ png: new Uint8Array([1]), seen: SEEN }))).toMatchObject({ code: 'NOT_FOUND' });
    expect(await run({ role: 'owner', state: 'idle' })).toMatchObject({ code: 'INVALID' });
    expect(reads(env)).toHaveLength(5);
    expect(raw(env).prepare('SELECT COUNT(*) AS n FROM sessions WHERE scope_request_id IS NOT NULL AND revoked_at IS NULL').all()).toEqual([{ n: 0 }]);
  });

  it('test_cases: reads only visible JSON attachments of that request, filters and masks', async () => {
    const env = testEnv();
    const own = await createRequest(ctxOf(env, PARTNER), FEATURE);
    const other = await createRequest(ctxOf(env, PARTNER), FEATURE);
    const visible = await attach(env, own.id, 'playwright.json', 'application/json', PW);
    await attach(env, own.id, 'vitest.json', 'application/json', JSON.stringify({ testResults: [{ name: 'a.test.ts', assertionResults: [{ fullName: 'Bearer abcdefghijklmnop1234567890 leaked', status: 'passed' }] }] }));
    await attach(env, own.id, 'draft.json', 'application/json', PW, { draft: true });
    await attach(env, own.id, 'internal.json', 'application/json', PW, { internal: true });
    await attach(env, own.id, 'notes.json', 'application/json', '{"hello":1}');
    await attach(env, other.id, 'other.json', 'application/json', PW);
    await attach(env, own.id, 'log.txt', 'text/plain', 'ok');
    const all = body(await callInspectTool(env, 'test_cases', { id: String(own.id) }));
    expect(all.reports.map((r: { filename: string }) => r.filename).sort()).toEqual(['playwright.json', 'vitest.json']);
    expect(all.totals).toMatchObject({ passed: 2, failed: 1 });
    expect(all.skipped.map((s: { filename: string }) => s.filename)).toEqual(['notes.json']);
    expect(JSON.stringify(all)).not.toContain('abcdefghijklmnop1234567890');
    expect(all.missing_evidence).toEqual(['test_report: the delivery carries no structured test report']);
    const pw = all.reports.find((r: { attachment_id: string }) => r.attachment_id === visible);
    expect(pw).toMatchObject({ kind: 'playwright', counts: { passed: 1, failed: 1 } });
    const failed = body(await callInspectTool(env, 'test_cases', { id: String(own.id), status: 'failed', match: 'INJECTION' }));
    expect(failed.reports.flatMap((r: { cases: unknown[] }) => r.cases)).toEqual([{ file: 'chat.spec.ts', name: 'chat.spec.ts › refuses injection', status: 'failed' }]);
    const capped = body(await callInspectTool(env, 'test_cases', { id: String(own.id), limit: 1 }));
    expect(capped.truncated).toBe(true);
    expect(body(await callInspectTool(env, 'test_cases', { id: String(other.id + 50) }))).toMatchObject({ code: 'NOT_FOUND' });
  });

  it('test_cases: says what is missing when nothing parses', async () => {
    const env = testEnv();
    const own = await createRequest(ctxOf(env, PARTNER), FEATURE);
    const result = body(await callInspectTool(env, 'test_cases', { id: String(own.id) }));
    expect(result.reports).toEqual([]);
    expect(result.missing_evidence[0]).toContain('no JSON test report');
  });

  it('chat_limits: limits, today\'s totals and AI caps, no e-mail, logged with request 0', async () => {
    const env = testEnv({ AI_DAILY_USD: '10', AI_MONTHLY_USD: '150' });
    const own = await createRequest(ctxOf(env, PARTNER), FEATURE);
    const now = new Date().toISOString();
    raw(env).exec(`INSERT INTO chat_sessions (user_email, user_name, transcript, draft, pending, created_at, updated_at) VALUES ('secret.person@acme.example', 'Người', '[]', '{}', '', '${now}', '${now}')`);
    raw(env).exec(`INSERT INTO chat_turns (session_id, user_email, outcome, model, cost_usd, created_at) VALUES (1, 'secret.person@acme.example', 'ok', 'm', 0.25, '${now}'), (1, 'secret.person@acme.example', 'refused', 'm', 0, '${now}')`);
    const text = JSON.stringify(body(await callInspectTool(env, 'chat_limits', {})));
    expect(text).not.toContain('@');
    const result = JSON.parse(text);
    expect(result.chat_limits).toMatchObject({ turnsPerDay: 60, createsPerDay: 5, dailyUsd: 2 });
    expect(result.chat_allowed_actions).toEqual(['create_request', 'comment_own_request', 'attach_own_request', 'request_capability']);
    expect(result.chat_today).toMatchObject({ turns: 2, cost_usd: 0.25, feature_usd_left: 1.75 });
    expect(result.ai_caps.daily).toMatchObject({ limit_usd: 10, spent_usd: 0 });
    expect(result.ai_caps.monthly.limit_usd).toBe(150);
    void own;
    expect(reads(env)).toEqual([{ request_id: 0, tool: 'chat_limits', attachment_id: null }]);
  });

  it('chat_source: listed, and every call (list, request, session, NOT_FOUND, invalid) is logged', async () => {
    const env = testEnv();
    expect(INSPECT_TOOLS.map((t) => t.name)).toContain('chat_source');
    const own = await createRequest(ctxOf(env, PARTNER), FEATURE);
    expect(body(await callInspectTool(env, 'chat_source', {})).sessions).toEqual([]);
    expect(body(await callInspectTool(env, 'chat_source', { id: `RT-${own.id}` })).created_via_chat).toBe(false);
    const missing = await callInspectTool(env, 'chat_source', { session_id: 999 }) as { isError?: boolean };
    expect(missing.isError).toBe(true);
    expect(body(await callInspectTool(env, 'chat_source', { id: 'RT-9999' })).code).toBe('NOT_FOUND');
    expect(body(await callInspectTool(env, 'chat_source', { id: 'nope' })).code).toBe('INVALID');
    expect(body(await callInspectTool(env, 'chat_source', { session_id: 'x' })).code).toBe('INVALID');
    expect(reads(env).map((r) => (r as { tool: string }).tool)).toEqual(Array(6).fill('chat_source'));
  });
});
