import { afterEach, describe, expect, it, vi } from 'vitest';
import { handleDispatch } from '../src/mcp/dispatch';
import { callTool } from '../src/mcp/tools';
import type { Actor } from '../src/services/context';
import { MAX_SUMMARY, maskAssignments, parseSessionLog, recordSessionLog, sessionLogSummary } from '../src/services/sessionLogs';
import { AGENT, ctxOf, testEnv } from './d1';

afterEach(() => vi.restoreAllMocks());
const none = (): void => undefined;
const quiet = (): void => { vi.spyOn(console, 'warn').mockImplementation(none); };
const block = (subject = 'Undermining Oversight', detail = 'curl -H x') => ({ kind: 'auto_mode_block', subject, detail });

describe('session logs (RT-1304)', () => {
  it('keeps names only: a token-looking subject is refused, long tokens and VAR values are cut', () => {
    expect(() => parseSessionLog({ outcome: 'error', signals: [{ kind: 'tool_error', subject: 'ghp_' + 'a'.repeat(36) }] })).toThrow(/subject/);
    expect(() => parseSessionLog({ outcome: 'error', signals: [{ kind: 'tool_error', subject: '' }] })).toThrow(/subject/);
    expect(() => parseSessionLog({ outcome: 'nope' })).toThrow(/outcome/);
    expect(() => parseSessionLog({ outcome: 'error', signals: [{ kind: 'weird', subject: 'Bash' }] })).toThrow(/kind/);
    expect(() => parseSessionLog({ outcome: 'error', signals: Array.from({ length: 21 }, () => block()) })).toThrow(/at most 20/);
    expect(() => parseSessionLog({ outcome: 'ok', session_ref: 'x'.repeat(30) })).toThrow(/session_ref/);
    const secret = 'sk-' + 'b'.repeat(40);
    const log = parseSessionLog({
      outcome: 'denied', request_code: 'RT-1304', summary: 'y '.repeat(3000),
      signals: [block('Undermining Oversight', `GH_TOKEN='abc def' FLY=xyz curl ${secret}`), { kind: 'tool_error', subject: 'Bash', detail: 'exit 1' }],
    });
    expect(log.signals[0]?.detail).toBe('GH_TOKEN=*** FLY=*** curl [cut]');
    expect(log.denials).toBe(1);
    expect(log.errors).toBe(1);
    expect(log.summary.length).toBeLessThanOrEqual(MAX_SUMMARY);
    expect(maskAssignments('A="x y" b=1 c')).toBe('A=*** b=*** c');
  });

  it('stores a digest; an auto-mode block also writes a session failure', async () => {
    quiet();
    const env = testEnv();
    const now = Date.parse('2026-11-26T08:00:00Z');
    const result = await recordSessionLog(env, 'account-2', { source: 'lead', outcome: 'denied', session_ref: 'abc12345', signals: [block()] }, now);
    expect(result).toMatchObject({ stored: true, safe_mode: false });
    const row = await env.DB.prepare('SELECT account, source, outcome, denials, errors, signals FROM session_logs').first<Record<string, unknown>>();
    expect(row).toMatchObject({ account: 'account-2', source: 'lead', outcome: 'denied', denials: 1, errors: 0 });
    expect(JSON.parse(String(row?.signals))).toEqual([block()]);
    const failure = await env.DB.prepare('SELECT kind, subject FROM session_failures').first();
    expect(failure).toEqual({ kind: 'auto_mode_block', subject: 'Undermining Oversight' });
    const sum = await sessionLogSummary(env, 7, now);
    expect(sum.by_account).toEqual({ 'account-2': { denied: 1 } });
    expect(sum.by_kind).toEqual({ auto_mode_block: 1 });
    expect(sum.top_subjects[0]).toEqual({ kind: 'auto_mode_block', subject: 'Undermining Oversight', count: 1 });
  });

  it('the dispatch door takes session_log with the account token (source lead) and refuses bad input', async () => {
    quiet();
    const env = testEnv({ CLOUD_DISPATCH_TOKEN: 'dispatch-secret' } as never);
    const post = (body: unknown, token = 'dispatch-secret') => handleDispatch(env, new Request('https://rt.test/mcp/dispatch', {
      method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: JSON.stringify(body),
    }), none);
    const ok = await post({ mode: 'session_log', source: 'hub', outcome: 'error', signals: [{ kind: 'api_error', subject: '529', detail: 'overloaded' }] });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({ state: 'recorded', stored: true });
    expect((await post({ mode: 'session_log', outcome: 'bad' })).status).toBe(400);
    expect((await post({ mode: 'session_log', outcome: 'ok' }, 'wrong')).status).toBe(401);
    const rows = await env.DB.prepare('SELECT account, source FROM session_logs').all();
    expect(rows.results).toEqual([{ account: 'account-1', source: 'lead' }]);
  });

  it('ingest_session_log takes digests from the iMac AI only, and routine_metrics shows them', async () => {
    quiet();
    const env = testEnv();
    const args = { account: 'account-3', outcome: 'denied', session_ref: 'run-42', signals: [block()] };
    const stored = await callTool(env, ctxOf(env, AGENT), 'ingest_session_log', args);
    expect(stored).not.toHaveProperty('isError');
    const cloud: Actor = { kind: 'agent', id: 'agent:cloud', name: 'Cloud', source: 'mcp' };
    expect(JSON.stringify(await callTool(env, ctxOf(env, cloud), 'ingest_session_log', args))).toMatch(/iMac|FORBIDDEN|forbidden/);
    const row = await env.DB.prepare('SELECT account, source FROM session_logs').all();
    expect(row.results).toEqual([{ account: 'account-3', source: 'collector' }]);
    const metrics = JSON.stringify(await callTool(env, ctxOf(env, AGENT), 'routine_metrics', {}));
    expect(metrics).toContain('session_logs');
    expect(metrics).toContain('Undermining Oversight');
  });
});
