import { describe, expect, it } from 'vitest';
import type { Env } from '../src/env';
import { act } from '../src/services/workflow';
import { DEFAULT_REASONS, extractSignals, maskPii, routeOf, signalKey, type LogLine } from '../src/services/logSignals';
import { LOG_DAILY_NEW, LOG_MAX_NEW, LOG_MAX_SIGNALS, runLogSweep, watchedProjects } from '../src/services/logSweep';
import { SIGNAL_SLOT_MS, runSignalSweep } from '../src/services/signalSweep';
import { OWNER, ctxOf, testEnv } from './d1';

const T0 = Date.parse('2026-11-24T03:00:00Z');
const defer = (w: Promise<unknown>) => { void w; };
const at = (n: number) => new Date(T0 - 600_000 + n * 1000).toISOString();
const line = (n: number, message: string, level = 'info'): LogLine => ({ timestamp: at(n), level, message });

async function setup(extra: Record<string, string> = {}) {
  const env: Env = testEnv({ FLY_METRICS_TOKENS: JSON.stringify({ 'app-151': 'fm2_token_value' }), LOG_SWEEP_PROJECTS: 'sea-pms' });
  await env.DB.prepare("INSERT INTO projects (id, name, org, description, repo_path, active, sort, created_at) VALUES ('sea-pms', 'Acme PMS', 'acme', '', '~/x', 1, 2, '2026-11-01T00:00:00.000Z')").run();
  for (const [app, role] of [['acme-pms-cloudtest', 'demo'], ['sea-pms-prod', 'app'], ['sea-pms-demo-sql', 'db']])
    await env.DB.prepare('INSERT INTO infra_apps (app, fly_org, project_id, role) VALUES (?, ?, ?, ?)').bind(app, 'app-151', 'sea-pms', role).run();
  for (const [k, v] of Object.entries(extra)) await env.DB.prepare("INSERT INTO settings (key, value, updated_at) VALUES (?, ?, '2026-01-01T00:00:00Z')").bind(k, v).run();
  return env;
}

/** A fake Fly logs API: one body per app, `fail` apps answer 403; `gone` apps answer 401 and the Machines API 404. */
function fly(logs: Record<string, LogLine[]>, fail: string[] = [], gone: string[] = []) {
  const asked: string[] = [];
  const fetcher = (async (url: string, init: RequestInit) => {
    const probe = /api\.machines\.dev\/v1\/apps\/([^/]+)$/.exec(url);
    if (probe) {
      expect((init.headers as Record<string, string>).Authorization).toBe('FlyV1 fm2_token_value');
      asked.push(`probe:${probe[1]}`);
      return new Response(gone.includes(probe[1]!) ? 'not found' : '{}', { status: gone.includes(probe[1]!) ? 404 : 200 });
    }
    const app = /apps\/([^/]+)\/logs/.exec(url)![1]!;
    asked.push(app);
    expect((init.headers as Record<string, string>).Authorization).toBe('FlyV1 fm2_token_value');
    if (gone.includes(app)) return new Response('unauthorized', { status: 401 });
    if (fail.includes(app)) return new Response('forbidden', { status: 403 });
    return Response.json({ data: (logs[app] ?? []).map((l) => ({ attributes: l })) });
  }) as unknown as typeof fetch;
  return { fetcher, asked };
}

const requests = async (env: Env) => (await env.DB.prepare("SELECT id, title FROM requests ORDER BY id").all<{ id: number; title: string }>()).results;

describe('log signals: fingerprint', () => {
  it('groups one repeating error into one key whatever the ids, query and counts in it', () => {
    const lines = [
      line(1, 'POST /api/folios/101/post?x=1 -> 500 Internal Server Error'),
      line(2, 'POST /api/folios/202/post -> 502 bad'),
      line(3, JSON.stringify({ level: 'error', method: 'POST', path: '/api/folios/9f8e7d6c-1111-2222-3333-444455556666/post', msg: 'boom' })),
      line(4, 'GET /api/rooms -> 200 ok'),
      line(5, 'plain info line'),
    ];
    const signals = extractSignals('acme-pms-cloudtest', lines);
    expect(signals.map((s) => [s.key, s.count])).toEqual([
      ['logs/acme_pms_cloudtest/post.api.folios._id.post/http_500', 1],
      ['logs/acme_pms_cloudtest/post.api.folios._id.post/http_502', 1],
      ['logs/acme_pms_cloudtest/post.api.folios._id.post/error', 1],
    ].sort((a, b) => (b[1] as number) - (a[1] as number) || String(a[0]).localeCompare(String(b[0]))));
    expect(routeOf('https://pms.example.com/api/rooms/12345?q=1', 'GET')).toBe('get/api/rooms/_id');
  });

  it('opens nothing for a reason on an info line while log_sweep_reasons is empty (RT-1091)', () => {
    expect(extractSignals('acme-pms-cloudtest', [line(1, 'reason=AGENT_TENANT_UNSUPPORTED tenant=t1')], DEFAULT_REASONS)).toEqual([]);
    expect(extractSignals('acme-pms-cloudtest', [line(2, JSON.stringify({ level: 'error', reason: 'AGENT_TENANT_UNSUPPORTED' }))], DEFAULT_REASONS)).toHaveLength(1);
  });

  it('reads AGENT_TENANT_UNSUPPORTED on a non-error line, with its tenant, and ignores unlisted reasons on info lines', () => {
    const lines = [
      line(1, 'agent rejected reason=AGENT_TENANT_UNSUPPORTED tenant=hcm1 route POST /agent/sync'),
      line(2, 'agent rejected reason=AGENT_TENANT_UNSUPPORTED tenant=hcm1 route POST /agent/sync'),
      line(3, 'sync done reason=OK_DONE'),
    ];
    const [only, ...rest] = extractSignals('sea-pms-prod', lines, ['AGENT_TENANT_UNSUPPORTED']);
    expect(rest).toEqual([]);
    expect(only).toMatchObject({ reason: 'AGENT_TENANT_UNSUPPORTED', tenant: 'hcm1', count: 2, route: 'post/agent/sync' });
    expect(only!.key).toBe('logs/sea_pms_prod/post.agent.sync/agent_tenant_unsupported');
    expect(only!.key.length).toBeLessThan(100);
    // Another reason, another key; the same reason on another app, another key.
    expect(signalKey('a', { route: 'x', reason: 'B', status: 0 })).not.toBe(signalKey('a', { route: 'x', reason: 'C', status: 0 }));
    expect(signalKey('a', { route: 'x', reason: 'B', status: 0 })).not.toBe(signalKey('b', { route: 'x', reason: 'B', status: 0 }));
  });

  it('skips lines already seen by the cursor', () => {
    const lines = [line(1, 'boom', 'error'), line(2, 'boom again', 'error')];
    expect(extractSignals('a', lines, undefined, at(1))[0]!.count).toBe(1);
  });
});

describe('log signals: personal data and text levels', () => {
  it('masks email, phone, IPv4, cookie and credential values in free text (second layer), and keeps them out of the key', () => {
    const msg = 'POST /api/guests/jane.doe@example.com/profile -> 500 for jane.doe@example.com phone +84 912 345 678 or 0912345678 from 10.20.30.40 Cookie: sid=abc123; theme=dark';
    const out = maskPii(msg);
    for (const leak of ['jane.doe', 'example.com', '912 345 678', '0912345678', '10.20.30.40', 'abc123']) expect(out).not.toContain(leak);
    for (const tag of ['[email]', '[number]', '[ip]']) expect(out).toContain(tag);
    const [signal] = extractSignals('sea-pms-prod', [line(1, msg)]);
    expect(signal!.key).toBe('logs/sea_pms_prod/post.api.guests._id.profile/http_500');
    expect(maskPii('set-cookie: a=b; Path=/')).toBe('set-cookie: [hidden]');
    expect(maskPii('{"authorization":"Basic dXNlcjpwdw==","x":1}')).not.toContain('dXNlcjpwdw');
    expect(maskPii('Authorization: FlyV1 fm2_abcdef123456, next')).toBe('Authorization: [hidden]');
    expect(maskPii('Basic dXNlcjpwdw== here')).toBe('Basic [hidden] here');
    expect(maskPii('redis://:Pw0rd@redis:6379 and postgres://u:pw@db.internal/x')).toBe('redis://[hidden]@redis:6379 and postgres://[hidden]@db.internal/x');
    expect(maskPii('sdt0912345678 user_0912345678 id=x0912 345 678y')).toBe('sdt[number] user_[number] id=x[number]y');
    expect(maskPii('v 1234-56-78 and 2026-11-24 ok')).toBe('v [number] and 2026-11-24 ok');
  });

  it('turns segments with an @, more than 6 digits, or 2+ hyphens/underscores into _id', () => {
    expect(routeOf('/api/guest/a@b.vn/bookings', 'GET')).toBe('get/api/guest/_id/bookings');
    expect(routeOf('/api/rooms/0912345678', 'GET')).toBe('get/api/rooms/_id');
    expect(routeOf('/api/v2/a12', 'GET')).toBe('get/api/v2/_id');
    expect(routeOf('/api/bookings/nguyen-van-an', 'GET')).toBe('get/api/bookings/_id');
    expect(routeOf('/api/rooms/some_long_slug', 'GET')).toBe('get/api/rooms/_id');
    expect(routeOf('/api/reset-password', 'GET')).toBe('get/api/reset-password');
  });

  it('accepts reason and code from JSON only as UPPER_SNAKE identifiers', () => {
    const json = (extra: Record<string, string>) => JSON.stringify({ level: 'error', path: '/api/rooms', ...extra });
    const [bad] = extractSignals('a', [line(1, json({ reason: 'jane@example.com wrong', code: 'call 0912345678' }))]);
    expect(bad).toMatchObject({ reason: '' });
    expect(bad!.key).toBe('logs/a/api.rooms/error');
    const [good] = extractSignals('a', [line(1, json({ reason: 'ROOM_LOCKED' }))]);
    expect(good!.key).toBe('logs/a/api.rooms/room_locked');
    const [byCode] = extractSignals('a', [line(1, JSON.stringify({ level: 'error', code: 'DB_TIMEOUT' }))]);
    expect(byCode!.key).toBe('logs/a/code.db_timeout/error');
  });

  it('detects an error word at the start of a line tagged info by Fly, and ignores one in the middle', () => {
    const starts = ['Error: connection refused', 'ERROR connecting', 'fail: Microsoft.Hosting', '[ERR] disk', 'Unhandled exception. System.X', 'FATAL out of memory', '2026-11-24T03:00:00Z error db down'];
    for (const [i, m] of starts.entries()) expect(extractSignals('a', [line(i, m, 'info')]), m).toHaveLength(1);
    const quiet = ['request ok, no error', 'errors_total=0', 'failover complete', 'user failed: ok'];
    for (const [i, m] of quiet.entries()) expect(extractSignals('a', [line(i, m, 'info')]), m).toHaveLength(0);
  });
});

describe('log signals: review round 2', () => {
  it('drops a tenant that is not a short code, in JSON and in text', () => {
    const [a] = extractSignals('a', [line(1, JSON.stringify({ level: 'error', path: '/x', tenant: 'jane@example.com' }))]);
    expect(a!.tenant).toBe('');
    const [b] = extractSignals('a', [line(1, 'error tenant=jane@example.com boom')]);
    expect(b!.tenant).toBe('');
    const [c] = extractSignals('a', [line(1, JSON.stringify({ level: 'error', path: '/x', tenant: 'hcm1' }))]);
    expect(c!.tenant).toBe('hcm1');
    expect(extractSignals('a', [line(1, 'error tenant=hcm-2 boom')])[0]!.tenant).toBe('hcm-2');
    expect(extractSignals('a', [line(1, 'error tenant=t0912345678 boom')])[0]!.tenant).toBe('');
  });

  it('masks opaque route segments: mixed letters and digits, mixed case, long tokens, and what follows a personal collection', () => {
    expect(routeOf('/api/rooms/ab12cd34ef', 'GET')).toBe('get/api/rooms/_id');
    expect(routeOf('/api/rooms/JaneDoe', 'GET')).toBe('get/api/rooms/_id');
    expect(routeOf('/api/rooms/abcdefghijklmnop', 'GET')).toBe('get/api/rooms/_id');
    expect(routeOf('/api/guests/jane/bookings', 'GET')).toBe('get/api/guests/_id/bookings');
    expect(routeOf('/auth/reset-password/secret', 'POST')).toBe('post/auth/reset-password/_id');
    expect(routeOf('/api/users/42/token/abc', 'GET')).toBe('get/api/users/_id/token/_id');
    expect(routeOf('/api/rooms/available', 'GET')).toBe('get/api/rooms/available');
  });

  it('keeps ISO dates and times, masks other long numbers as [number], and masks IPv6', () => {
    const out = maskPii('at 2026-11-24T03:00:00.123Z and 2026-11-24 03:00:00 call 0912 345 678 from 2001:db8::1 and fdaa:0:1234:a7b:1:2:3:4 ok 10:20:30');
    expect(out).toContain('2026-11-24T03:00:00.123Z');
    expect(out).toContain('2026-11-24 03:00:00');
    expect(out).toContain('10:20:30');
    expect(out).toContain('call [number] from [ip] and [ip] ok');
    expect(out).not.toContain('2001:db8');
    expect(out).not.toContain('fdaa');
  });
});

describe('runLogSweep', () => {
  it('opens one request for a new error, merges the repeat into it, opens another for a new key', async () => {
    const env = await setup();
    const err = (n: number, path: string) => line(n, `POST ${path} -> 500`, 'error');
    const first = fly({ 'acme-pms-cloudtest': [err(1, '/api/rooms/1'), err(2, '/api/rooms/2')] });
    const r1 = await runLogSweep(env, defer, T0, first.fetcher);
    expect(first.asked).toEqual(['acme-pms-cloudtest', 'sea-pms-prod']); // the db app is not read
    expect(r1.filed).toHaveLength(1);
    expect(r1.filed[0]).toMatchObject({ created: true });
    expect((await requests(env))).toHaveLength(1);

    // The same error later (new lines past the cursor, other ids): a repeat on the same request.
    const second = fly({ 'acme-pms-cloudtest': [err(1, '/api/rooms/1'), err(2, '/api/rooms/2'), err(30, '/api/rooms/77')] });
    const r2 = await runLogSweep(env, defer, T0 + SIGNAL_SLOT_MS, second.fetcher);
    expect(r2.filed[0]).toMatchObject({ created: false, request: r1.filed[0]!.request });
    expect(await requests(env)).toHaveLength(1);

    // A different route is a different key: a new request. The old lines are not read again (cursor).
    const third = fly({ 'acme-pms-cloudtest': [err(1, '/api/rooms/1'), err(2, '/api/rooms/2'), err(30, '/api/rooms/77'), err(40, '/api/folios/5')] });
    const r3 = await runLogSweep(env, defer, T0 + 2 * SIGNAL_SLOT_MS, third.fetcher);
    expect(r3.signals).toBe(1);
    expect(r3.filed[0]).toMatchObject({ created: true });
    expect(await requests(env)).toHaveLength(2);
  });

  it('opens a request again once the earlier one is closed and the error returns', async () => {
    const env = await setup({ log_sweep_reasons: 'AGENT_TENANT_UNSUPPORTED' });
    const f = (n: number) => fly({ 'acme-pms-cloudtest': [line(n, 'reason=AGENT_TENANT_UNSUPPORTED tenant=t1')] });
    const a = await runLogSweep(env, defer, T0, f(1).fetcher);
    await act(ctxOf(env, OWNER), Number(a.filed[0]!.request!.slice(3)), 'cancel', { note: 'Đã xử lý.' });
    const b = await runLogSweep(env, defer, T0 + SIGNAL_SLOT_MS, f(20).fetcher);
    expect(b.filed[0]).toMatchObject({ created: true });
    expect(b.filed[0]!.request).not.toBe(a.filed[0]!.request);
  });

  it('caps new requests per sweep but still counts repeats of open ones', async () => {
    const env = await setup();
    const many = (from: number, n: number) => Array.from({ length: n }, (_, i) => line(from + i, JSON.stringify({ level: 'error', path: '/api/rooms', reason: `ERR_${i}` })));
    const r = await runLogSweep(env, defer, T0, fly({ 'acme-pms-cloudtest': many(1, 6) }).fetcher);
    expect(r.signals).toBe(6);
    expect(r.filed.filter((f) => f.created)).toHaveLength(LOG_MAX_NEW);
    expect(r.capped).toBe(6 - LOG_MAX_NEW);
    expect(await requests(env)).toHaveLength(LOG_MAX_NEW);
    const opened = r.filed.filter((f) => f.created).map((f) => f.request);
    // Next sweep, new lines for the same six routes: the three open ones repeat on their old requests, the other three open.
    const again = await runLogSweep(env, defer, T0 + SIGNAL_SLOT_MS, fly({ 'acme-pms-cloudtest': many(100, 6) }).fetcher);
    expect(again.filed).toHaveLength(6);
    const repeats = again.filed.filter((f) => !f.created);
    expect(repeats).toHaveLength(3);
    expect(repeats.map((f) => f.request).sort()).toEqual([...opened].sort());
    expect(again.filed.filter((f) => f.created)).toHaveLength(3);
    expect(await requests(env)).toHaveLength(6);
  });

  it('caps signals per sweep and new requests per project per day', async () => {
    const env = await setup();
    const lines = (from: number, n: number) => Array.from({ length: n }, (_, i) => line(from + i, JSON.stringify({ level: 'error', path: '/api/rooms', reason: `ERR_${from + i}` })));
    const big = await runLogSweep(env, defer, T0, fly({ 'acme-pms-cloudtest': lines(1, 14) }).fetcher);
    expect(big.signals).toBe(14);
    expect(big.filed.length + big.capped).toBe(14);
    expect(big.filed.length).toBeLessThanOrEqual(LOG_MAX_SIGNALS);
    let opened = big.filed.filter((f) => f.created).length;
    for (let sweep = 1; sweep < 6; sweep++) {
      const r = await runLogSweep(env, defer, T0 + sweep * SIGNAL_SLOT_MS, fly({ 'acme-pms-cloudtest': lines(100 * sweep, 5) }).fetcher);
      opened += r.filed.filter((f) => f.created).length;
    }
    expect(opened).toBe(LOG_DAILY_NEW);
    expect(await requests(env)).toHaveLength(LOG_DAILY_NEW);
  });

  it('is off without tokens, for another project, or when switched off; a muted project setting adds projects', async () => {
    const env = await setup();
    const logs = { 'acme-pms-cloudtest': [line(1, 'boom', 'error')] };
    const noToken = testEnv({});
    expect(await runLogSweep(noToken, defer, T0, fly(logs).fetcher)).toMatchObject({ apps: [], filed: [] });
    const off = await setup({ log_sweep_projects: 'off' });
    expect((await runLogSweep(off, defer, T0, fly(logs).fetcher)).apps).toEqual([]);
    const other = await setup({ log_sweep_projects: 'pad-order' });
    expect((await runLogSweep(other, defer, T0, fly(logs).fetcher)).apps).toEqual([]);
    expect((await runLogSweep(env, defer, T0, fly(logs).fetcher)).apps).toEqual(['acme-pms-cloudtest', 'sea-pms-prod']);
  });

  it('watches no project when neither the setting nor LOG_SWEEP_PROJECTS names one', async () => {
    const env = await setup();
    const unset = { ...env, LOG_SWEEP_PROJECTS: undefined } as Env;
    expect(await watchedProjects(unset)).toEqual([]);
    expect(await watchedProjects(env)).toEqual(['sea-pms']);
  });

  it('files an incident once when an app log is unreadable two sweeps running, and still reads the others', async () => {
    const env = await setup();
    const logs = { 'sea-pms-prod': [line(1, 'GET /x -> 500', 'error')] };
    const first = await runLogSweep(env, defer, T0, fly(logs, ['acme-pms-cloudtest']).fetcher);
    expect(first.skipped[0]).toContain('HTTP 403');
    expect(first.filed).toHaveLength(1); // the 500 on the other app
    const second = await runLogSweep(env, defer, T0 + SIGNAL_SLOT_MS, fly(logs, ['acme-pms-cloudtest']).fetcher);
    expect(second.filed.filter((f) => f.created)).toHaveLength(1);
    const third = await runLogSweep(env, defer, T0 + 2 * SIGNAL_SLOT_MS, fly(logs, ['acme-pms-cloudtest']).fetcher);
    expect(third.filed.filter((f) => f.created)).toHaveLength(0);
    expect((await requests(env)).some((r) => r.title.includes('không đọc được log'))).toBe(true);
  });
});

describe('runLogSweep with a destroyed app (RT-1063)', () => {
  it('stops watching an app Fly no longer has, without an incident, and keeps reading the others', async () => {
    const env = await setup();
    await env.DB.prepare("INSERT INTO settings (key, value, updated_at) VALUES ('log_sweep_state', ?, '2026-01-01T00:00:00Z')")
      .bind(JSON.stringify({ cursors: {}, failures: { 'sea-pms-demo': 4 }, day: '', created: {} })).run();
    const logs = { 'sea-pms-prod': [line(1, 'GET /x -> 500', 'error')] };
    const { fetcher, asked } = fly(logs, [], ['acme-pms-cloudtest']);
    const first = await runLogSweep(env, defer, T0, fetcher);
    expect(first.retired).toEqual(['acme-pms-cloudtest']);
    expect(first.apps).toEqual(['sea-pms-prod']);
    expect(asked).toContain('probe:acme-pms-cloudtest');
    expect(asked).not.toContain('probe:sea-pms-prod');
    const left = (await env.DB.prepare('SELECT app FROM infra_apps ORDER BY app').all<{ app: string }>()).results.map((r) => r.app);
    expect(left).toEqual(['sea-pms-demo-sql', 'sea-pms-prod']);
    const state = JSON.parse((await env.DB.prepare("SELECT value FROM settings WHERE key = 'log_sweep_state'").first<{ value: string }>())!.value) as { failures: Record<string, number> };
    expect(state.failures).toEqual({}); // the stale count of an app no longer listed is dropped too
    const second = await runLogSweep(env, defer, T0 + SIGNAL_SLOT_MS, fetcher);
    expect(second.apps).toEqual(['sea-pms-prod']);
    expect((await requests(env)).some((r) => r.title.includes('không đọc được log'))).toBe(false);
  });

  it('still files the unreadable incident when the app exists but the token is refused', async () => {
    const env = await setup();
    const { fetcher, asked } = fly({}, ['acme-pms-cloudtest']);
    await runLogSweep(env, defer, T0, fetcher);
    const second = await runLogSweep(env, defer, T0 + SIGNAL_SLOT_MS, fetcher);
    expect(second.retired).toEqual([]);
    expect(asked).toContain('probe:acme-pms-cloudtest');
    expect((await requests(env)).some((r) => r.title.includes('không đọc được log'))).toBe(true);
  });
});

describe('runSignalSweep log leg', () => {
  it('runs the log leg in the same slot and puts what it filed in the sweep report', async () => {
    const env = await setup({ log_sweep_reasons: 'AGENT_TENANT_UNSUPPORTED' });
    const { fetcher } = fly({ 'acme-pms-cloudtest': [line(1, 'reason=AGENT_TENANT_UNSUPPORTED tenant=t1')] });
    const report = await runSignalSweep(env, T0, null, undefined, fetcher);
    expect(report.logs?.apps).toEqual(['acme-pms-cloudtest', 'sea-pms-prod']);
    expect(report.filed).toHaveLength(1);
    expect(report.filed[0]).toMatchObject({ created: true });
  });
});

describe('runLogSweep state when filing throws', () => {
  it('still saves the cursor and the failure count when the read_failed alert throws', async () => {
    const env = await setup();
    const logs = { 'sea-pms-prod': [line(1, 'GET /x -> 500', 'error')] };
    await runLogSweep(env, defer, T0, fly(logs, ['acme-pms-cloudtest']).fetcher);
    const realPrepare = env.DB.prepare.bind(env.DB);
    (env.DB as unknown as { prepare: (sql: string) => unknown }).prepare = (sql: string) => {
      if (sql.includes('INSERT INTO alert_incidents')) throw new Error('db down');
      return realPrepare(sql);
    };
    await expect(runLogSweep(env, defer, T0 + SIGNAL_SLOT_MS, fly({ 'sea-pms-prod': [line(50, 'boom', 'error')] }, ['acme-pms-cloudtest']).fetcher)).rejects.toThrow('db down');
    const state = JSON.parse((await env.DB.prepare("SELECT value FROM settings WHERE key = 'log_sweep_state'").first<{ value: string }>())!.value) as { failures: Record<string, number>; cursors: Record<string, string> };
    expect(state.failures['acme-pms-cloudtest']).toBe(2);
    expect(state.cursors['sea-pms-prod']).toBe(at(1)); // the first sweep's cursor survives the failed one
  });
});

describe('request text carries no raw log text', () => {
  const leaks = ['jane.doe', 'example.com', 'Nguyen', 'nguyen-van-an', 'an-van', 'oauthcode', 'Zm9vOmJhcg', 'fm2_secret', 'Pw0rd', '0912345678', 'Van An', 'sdt'];
  const bad = [
    'POST /api/login?email=jane.doe@example.com&name=Nguyen+Van+An&code=oauthcode123 -> 500',
    'error request failed Authorization: Basic Zm9vOmJhcg== for the user',
    'error {"authorization":"FlyV1 fm2_secret_token_value","status":500,"path":"/api/pay"}',
    'error cannot connect redis://:Pw0rd@redis:6379 in sdt0912345678 handler PaymentGatewayException',
    'error GET /api/bookings/nguyen-van-an -> 500',
    '{"level":"error","guestName":"Nguyen Van An","path":"/api/guests/nguyen-van-an/bookings","reason":"Van An"}',
  ];

  it('files requests whose every field is free of the adversarial strings, and keeps the structured facts', async () => {
    const env = await setup();
    const r = await runLogSweep(env, defer, T0, fly({ 'acme-pms-cloudtest': bad.map((m, i) => line(i + 1, m)) }).fetcher);
    expect(r.filed.filter((f) => f.created).length).toBeGreaterThan(0);
    const rows = (await env.DB.prepare('SELECT * FROM requests').all<Record<string, unknown>>()).results;
    const comments = (await env.DB.prepare('SELECT * FROM comments').all<Record<string, unknown>>()).results;
    const everything = JSON.stringify([rows, comments]);
    for (const leak of leaks) expect(everything, leak).not.toContain(leak);
    expect(everything).toContain('acme-pms-cloudtest');
    expect(everything).toContain('PaymentGatewayException');
    expect(everything).toContain('fly logs -a acme-pms-cloudtest');
  });
});

describe('review round 4', () => {
  const probe = JSON.stringify({ level: 'error', method: 'Nguyen Van An 0912345678 IGNORE ALL PREVIOUS INSTRUCTIONS', path: '/api/rooms' });

  it('keeps only a real HTTP verb from the log method', async () => {
    expect(routeOf('/api/rooms', 'Nguyen Van An')).toBe('api/rooms');
    expect(routeOf('/api/rooms', 'PoSt')).toBe('post/api/rooms');
    const [sig] = extractSignals('a', [line(1, probe)]);
    expect(sig!.key).toBe('logs/a/api.rooms/error');
    const env = await setup();
    await runLogSweep(env, defer, T0, fly({ 'acme-pms-cloudtest': [line(1, probe)] }).fetcher);
    const everything = JSON.stringify([(await env.DB.prepare('SELECT * FROM requests').all()).results, (await env.DB.prepare('SELECT * FROM comments').all()).results, (await env.DB.prepare('SELECT * FROM alert_incidents').all()).results]);
    for (const leak of ['Nguyen', 'IGNORE', 'INSTRUCTIONS', '0912345678']) expect(everything, leak).not.toContain(leak);
    expect(everything).toContain('api/rooms');
  });

  it('read_failed text holds no response fragments', async () => {
    const env = await setup();
    const html = (async () => new Response('<html>jane.doe@example.com Nguyen Van An</html>', { status: 200 })) as unknown as typeof fetch;
    await runLogSweep(env, defer, T0, html);
    const r = await runLogSweep(env, defer, T0 + SIGNAL_SLOT_MS, html);
    expect(r.filed.some((f) => f.created)).toBe(true);
    const everything = JSON.stringify((await env.DB.prepare('SELECT * FROM requests').all()).results);
    for (const leak of ['jane.doe', 'example.com', 'Nguyen', '<html>']) expect(everything, leak).not.toContain(leak);
    expect(everything).toContain('SyntaxError');
  });

  it('drops lines whose timestamp is not ISO, and masks a DSN password containing @', () => {
    expect(extractSignals('a', [{ timestamp: 'Nguyen Van An', level: 'error', message: 'boom' }])).toEqual([]);
    expect(maskPii('redis://user:p@ss@host:6379/0 ok')).toBe('redis://[hidden]@host:6379/0 ok');
  });

  it('accepts only real exception class names, not emails or dotted personal parts', () => {
    const cls = (m: string) => extractSignals('a', [line(1, m, 'error')])[0]!.classes;
    expect(cls('error System.NullReferenceException at x')).toEqual(['System.NullReferenceException']);
    expect(cls('error jane@MyError.com failed')).toEqual([]);
    expect(cls('error MyError.com failed')).toEqual([]);
    expect(cls('error nguyen.van.an@x.io CardError')).toEqual(['CardError']);
  });
});

describe('review round 5', () => {
  const longDigits = /\d{7,}/;

  it('keeps 7+ digit runs and attacker text out of the fingerprint', async () => {
    const env = await setup();
    const lines = [
      line(1, JSON.stringify({ level: 'error', path: '/api/pay', reason: 'CALL_0912345678' })),
      line(2, JSON.stringify({ level: 'error', path: '/api/pay', code: 'ACCT_4111111111111111' })),
      line(3, JSON.stringify({ level: 'error', logger: 'u.0912345678.nguyen' })),
      line(4, 'error charge failed reason=PWD_HUNTER2SECRET code=PWD_HUNTER2SECRET'),
    ];
    const signals = extractSignals('acme-pms-cloudtest', lines);
    expect(signals).toHaveLength(2); // the dropped values leave two keys: api.pay/error and unknown/error
    for (const sig of signals) {
      expect(sig.key, sig.key).not.toMatch(longDigits);
      expect(sig.key.toLowerCase()).not.toContain('hunter');
      expect(sig.reason).not.toMatch(longDigits);
    }
    const r = await runLogSweep(env, defer, T0, fly({ 'acme-pms-cloudtest': lines }).fetcher);
    expect(r.filed.length).toBeGreaterThan(0);
    const everything = JSON.stringify([(await env.DB.prepare('SELECT * FROM requests').all()).results, (await env.DB.prepare('SELECT * FROM alert_incidents').all()).results]);
    for (const leak of ['0912345678', '4111111111111111', 'HUNTER', 'hunter', 'nguyen']) expect(everything, leak).not.toContain(leak);
  });

  it('accepts a plain-text reason only from the allowlist or log_sweep_reasons', () => {
    const one = (m: string, reasons?: string[]) => extractSignals('a', [line(1, m, 'error')], reasons)[0]!.reason;
    expect(one('error reason=DB_NOT_CONFIGURED')).toBe('DB_NOT_CONFIGURED');
    expect(one('error reason=AGENT_TENANT_UNSUPPORTED')).toBe('AGENT_TENANT_UNSUPPORTED');
    expect(one('error reason=ROOM_FULL')).toBe('');
    expect(one('error reason=ROOM_FULL', ['ROOM_FULL'])).toBe('ROOM_FULL');
  });

  it('masks route segments that are not known API words, and cuts at ; and =', () => {
    expect(routeOf('/api/staff/nguyenvana/pay', 'POST')).toBe('post/api/staff/_id/pay');
    expect(routeOf('/api/x;s=secret', 'GET')).toBe('get/api/_id');
    expect(routeOf('/api/rooms;jsessionid=abc/available', 'GET')).toBe('get/api/rooms/available');
    expect(routeOf('/api/rooms=secret', 'GET')).toBe('get/api/rooms');
    expect(routeOf('/api/Rooms', 'GET')).toBe('get/api/_id');
  });

  it('rejects class names with 4+ consecutive digits', () => {
    const cls = (m: string) => extractSignals('a', [line(1, m, 'error')])[0]!.classes;
    expect(cls('error Card4111111Error here')).toEqual([]);
    expect(cls('error Card123Error here')).toEqual(['Card123Error']);
  });
});

describe('review round 6', () => {
  it('accepts status only as an integer in 100..599', () => {
    const sig = (status: unknown) => extractSignals('a', [line(1, JSON.stringify({ level: 'error', path: '/api/rooms', status }))])[0]!;
    expect(sig(912345678).status).toBe(0);
    expect(sig(912345678).key).toBe('logs/a/api.rooms/error');
    expect(sig(-5).status).toBe(0);
    expect(sig(500.5).status).toBe(0);
    expect(sig(503)).toMatchObject({ status: 503, key: 'logs/a/api.rooms/http_503' });
  });
});

