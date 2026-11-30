import { afterEach, describe, expect, it, vi } from 'vitest';
import { handleDispatch } from '../src/mcp/dispatch';
import { modeOf } from '../src/services/accountModes';
import { fireText } from '../src/services/firePrompt';
import { buildManifest, manifestLine } from '../src/services/needsManifest';
import { failureSummary, parseFailure, recordPreflight, recordSessionFailure } from '../src/services/sessionFailures';
import { testEnv } from './d1';

afterEach(() => vi.restoreAllMocks());
const none = (): void => undefined;
const quiet = (): void => { vi.spyOn(console, 'warn').mockImplementation(none); };

describe('session failure reports (RT-1165 B)', () => {
  it('validates the kind and keeps names only', () => {
    expect(() => parseFailure({ kind: 'oops' })).toThrow(/kind/);
    expect(() => parseFailure({ kind: 'key_missing', subject: 'a value with $(x) and "quotes"' })).toThrow(/subject/);
    expect(() => parseFailure({ kind: 'key_missing', subject: 'GH_TOKEN', door: 'nowhere' })).toThrow(/door/);
    const secret = 'ghp_' + 'a'.repeat(36);
    expect(parseFailure({ kind: 'access_denied', subject: 'mcp/cloud', detail: `got 403 with ${secret}` }).detail).not.toContain(secret);
  });

  it('stores a report and sums it per account, day, name and preflight pass rate', async () => {
    quiet();
    const env = testEnv();
    const now = Date.parse('2026-11-25T10:00:00Z');
    await recordSessionFailure(env, 'account-2', { kind: 'key_missing', subject: 'FLY_API_TOKEN_X', request_code: 'RT-1165' }, now);
    await recordSessionFailure(env, 'account-2', { kind: 'access_denied', subject: 'access service token', door: 'mcp_cloud' }, now);
    await recordSessionFailure(env, 'account-1', { kind: 'key_missing', subject: 'FLY_API_TOKEN_X' }, now);
    await recordPreflight(env, 'account-1', true, [], now);
    await recordPreflight(env, 'account-2', false, ['FLY_API_TOKEN_X'], now);
    const sum = await failureSummary(env, 7, now);
    expect(sum.by_account['account-2']).toEqual({ key_missing: 1, access_denied: 1 });
    expect(sum.by_day['2026-11-25']).toBe(3);
    expect(sum.top_subjects[0]).toEqual({ kind: 'key_missing', subject: 'FLY_API_TOKEN_X', count: 2 });
    expect(sum.preflight).toEqual({ runs: 2, passed: 1, pass_rate: 0.5, missing: { FLY_API_TOKEN_X: 1 } });
  });

  it('the fifth failure of one kind in an hour pauses the account once; a different account is untouched', async () => {
    quiet();
    const env = testEnv();
    const now = Date.parse('2026-11-25T10:00:00Z');
    const trips: boolean[] = [];
    for (let i = 0; i < 5; i++) trips.push((await recordSessionFailure(env, 'account-3', { kind: 'key_expired', subject: 'GH_TOKEN', request_code: `RT-100${i}` }, now + i * 1000)).safe_mode);
    expect(trips).toEqual([false, false, false, false, true]);
    const mode = await modeOf(env, 'account-3', now + 10_000);
    expect(mode).toMatchObject({ mode: 'paused', by: 'hub:session-failures' });
    expect(mode.until).toBe(new Date(now + 4000 + 3_600_000).toISOString());
    expect((await recordSessionFailure(env, 'account-3', { kind: 'key_expired', subject: 'GH_TOKEN' }, now + 20_000)).safe_mode).toBe(false);
    expect((await modeOf(env, 'account-1', now)).mode).toBe('active');
    const log = await env.DB.prepare("SELECT COUNT(*) AS n FROM account_mode_log WHERE account = 'account-3'").first<{ n: number }>();
    expect(log?.n).toBe(1);
  });

  it('one session listing many missing request keys, or repeating its preflight, does not pause the account', async () => {
    quiet();
    const env = testEnv();
    const now = Date.parse('2026-11-25T10:00:00Z');
    for (let i = 0; i < 8; i++) await recordSessionFailure(env, 'account-1', { kind: 'key_missing', subject: `KEY_${i}`, door: 'other', request_code: 'RT-1165' }, now + i);
    for (let i = 0; i < 8; i++) await recordSessionFailure(env, 'account-2', { kind: 'access_denied', subject: 'access service token', request_code: 'RT-1165' }, now + i);
    expect((await modeOf(env, 'account-1', now)).mode).toBe('active');
    expect((await modeOf(env, 'account-2', now)).mode).toBe('active');
  });

  it('refuses a subject that is a token', () => {
    expect(() => parseFailure({ kind: 'key_missing', subject: 'ghp_' + 'a'.repeat(36) })).toThrow(/subject/);
    expect(() => parseFailure({ kind: 'key_missing', subject: 'abcdefghijklmnopqrstuvwxyz0123' })).toThrow(/subject/);
    expect(parseFailure({ kind: 'key_missing', subject: 'FLY_API_TOKEN_ACME_EINVOICE_GATE' }).subject).toBe('FLY_API_TOKEN_ACME_EINVOICE_GATE');
  });

  it('failures older than an hour do not trip the safe mode', async () => {
    quiet();
    const env = testEnv();
    const now = Date.parse('2026-11-25T10:00:00Z');
    for (let i = 0; i < 6; i++) await recordSessionFailure(env, 'account-4', { kind: 'auto_mode_block', subject: 'Bash' }, now - 3 * 3_600_000 + i);
    expect((await modeOf(env, 'account-4', now)).mode).toBe('active');
  });

  it('the dispatch door takes session_failure and preflight with the account token and refuses bad input', async () => {
    quiet();
    const env = testEnv({ CLOUD_DISPATCH_TOKEN: 'dispatch-secret' } as never);
    const post = (body: unknown, token = 'dispatch-secret') => handleDispatch(env, new Request('https://rt.test/mcp/dispatch', {
      method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: JSON.stringify(body),
    }), none);
    const ok = await post({ mode: 'session_failure', kind: 'tool_forbidden', subject: 'WebFetch', request_code: 'RT-1165' });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({ state: 'recorded', stored: true, safe_mode: false });
    expect((await post({ mode: 'preflight', ok: false, missing: ['GH_TOKEN'] })).status).toBe(200);
    expect((await post({ mode: 'session_failure', kind: 'nope' })).status).toBe(400);
    expect((await post({ mode: 'session_failure', kind: 'key_missing' }, 'wrong')).status).toBe(401);
    const rows = await env.DB.prepare('SELECT kind, subject FROM session_failures').all<{ kind: string; subject: string }>();
    expect(rows.results).toEqual([{ kind: 'tool_forbidden', subject: 'WebFetch' }]);
  });
});

describe('needs manifest (RT-1165 C)', () => {
  const project = { github: 'example-org/request-tracking', toolchain: 'web' };
  it('lists the keys the request names plus GH_TOKEN, and what the kit lacks', () => {
    const m = buildManifest({ title: 'Deploy', description: 'dùng FLY_API_TOKEN_RT và SENTRY_AUTH_TOKEN' }, project, ['SENTRY_AUTH_TOKEN']);
    expect(m.keys).toEqual(expect.arrayContaining(['GH_TOKEN', 'FLY_API_TOKEN_RT', 'SENTRY_AUTH_TOKEN']));
    expect(m.missing_in_kit).toEqual(['FLY_API_TOKEN_RT']);
    expect(m.doors).toContain('/mcp/cloud');
    const line = manifestLine(m);
    expect(line).toContain('missing_in_kit=FLY_API_TOKEN_RT');
    expect(line).toContain('Access service token');
  });

  it('rides in the fire text; an unsafe line is dropped', () => {
    const base = { name: 'account-1' as const, url: 'https://x.test', token: 't', plan: 'max' as const, sessions: 1, fires: 1, dispatchToken: 'abc' };
    const wakeFor = { id: 1165, project_id: 'request-tracking', github: 'example-org/request-tracking', toolchain: 'web' };
    const line = manifestLine(buildManifest({ title: 'x' }, project, []));
    expect(fireText({ ...base, wakeFor: { ...wakeFor, needs: line } })).toContain(line);
    expect(fireText({ ...base, wakeFor: { ...wakeFor, needs: 'x`rm -rf /`' } })).not.toContain('rm -rf');
    expect(fireText({ ...base, wakeFor })).not.toContain('Needs of this request');
  });
});
