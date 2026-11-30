import { describe, expect, it } from 'vitest';
import type { Env } from '../src/env';
import { SENTRY_MAX_NEW, readEvent, runSentrySweep, sentryMap } from '../src/services/sentrySweep';
import { testEnv } from './d1';

const T0 = Date.parse('2026-11-25T10:00:00Z');
const defer = (w: Promise<unknown>) => { void w; };
const issue = (n: number) => ({ id: `${100 + n}`, shortId: `REQUEST-TRACKING-${n}`, title: `TypeError: boom ${n} Nguyen Van A`, culprit: 'GET /api/requests', level: 'error', count: '4', firstSeen: '2026-11-25T09:00:00Z', lastSeen: '2026-11-25T09:50:00Z', permalink: `https://sr-l6.sentry.io/issues/${100 + n}/` });
const event = (requestId: string) => ({
  tags: [{ key: 'request_id', value: requestId }, { key: 'other', value: 'x' }],
  entries: [{ type: 'exception', data: { values: [{ type: 'TypeError', stacktrace: { frames: [
    { function: 'main', filename: 'node_modules/hono/dist/x.js', lineno: 1, in_app: false },
    { function: 'listRequests', filename: '/app/src/routes/api.ts', lineno: 42, in_app: true },
  ] } }] } }],
});

function sentry(issues: unknown[], ev: unknown, status = 200) {
  const asked: string[] = [];
  const fetcher = (async (url: string, init: RequestInit) => {
    asked.push(url);
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer sntrys_token');
    if (status !== 200) return new Response('no', { status });
    return Response.json(/events\/latest/.test(url) ? ev : issues);
  }) as unknown as typeof fetch;
  return { fetcher, asked };
}

const envOf = (): Env => testEnv({ SENTRY_AUTH_TOKEN: 'sntrys_token' });
const seed = async (env: Env): Promise<Env> => {
  await env.DB.prepare("INSERT OR IGNORE INTO projects (id, name, org, description, repo_path, active, sort, created_at) VALUES ('request-tracking', 'Request Tracking', 'sr', '', '~/x', 1, 1, '2026-11-01T00:00:00.000Z')").run();
  return env;
};

describe('Sentry sweep leg (RT-1168)', () => {
  it('reads the request id and in-app stack of an event', () => {
    expect(readEvent(event('7f3a9c1e-1111-4222-8333-944455556666'))).toEqual({
      requestId: '7f3a9c1e-1111-4222-8333-944455556666', type: 'TypeError', frames: ['listRequests (src/routes/api.ts:42)'],
    });
    expect(readEvent(event('bad id with spaces')).requestId).toBe('');
  });

  it('is off without a token and without a mapped project', async () => {
    const f = sentry([issue(1)], event('aaaaaaaa-1'));
    expect((await runSentrySweep(testEnv(), defer, T0, f.fetcher)).projects).toEqual([]);
    expect(f.asked).toEqual([]);
    const env = await seed(envOf());
    await env.DB.prepare("INSERT INTO settings (key, value, updated_at) VALUES ('sentry_projects', 'off', '2026-01-01T00:00:00Z')").run();
    expect(await sentryMap(env)).toEqual({});
    expect((await runSentrySweep(env, defer, T0, f.fetcher)).projects).toEqual([]);
  });

  it('files one request per issue with the request id and stack, and a repeat only counts', async () => {
    const env = await seed(envOf());
    const f = sentry([issue(1)], event('7f3a9c1e-1111-4222-8333-944455556666'));
    const first = await runSentrySweep(env, defer, T0, f.fetcher);
    expect(first.projects).toEqual(['request-tracking']);
    expect(first.filed).toHaveLength(1);
    expect(first.filed[0]!.created).toBe(true);
    const row = await env.DB.prepare('SELECT title, description FROM requests ORDER BY id DESC LIMIT 1').first<{ title: string; description: string }>();
    expect(row?.title).toContain('TypeError');
    expect(row?.description).toContain('requestId: 7f3a9c1e-1111-4222-8333-944455556666');
    // The exception message and the culprit are free text: they stay in Sentry (the request links to it).
    expect(row?.description).not.toContain('boom');
    expect(row?.description).not.toContain('Nguyen');
    expect(row?.description).not.toContain('GET /api/requests');
    expect(row?.title).not.toContain('boom');
    expect(row?.description).toContain('listRequests (src/routes/api.ts:42)');
    const again = await runSentrySweep(env, defer, T0 + 1800_000, f.fetcher);
    expect(again.filed[0]!.created).toBe(false);
  });

  it('caps new requests per sweep and reports an unreadable project instead of throwing', async () => {
    const env = await seed(envOf());
    const many = Array.from({ length: SENTRY_MAX_NEW + 2 }, (_, i) => issue(i + 1));
    const report = await runSentrySweep(env, defer, T0, sentry(many, event('aaaaaaaa-1')).fetcher);
    expect(report.filed.filter((o) => o.created)).toHaveLength(SENTRY_MAX_NEW);
    expect(report.capped).toBe(2);
    const bad = await runSentrySweep(await seed(envOf()), defer, T0, sentry([], {}, 403).fetcher);
    expect(bad.skipped).toEqual(['request-tracking (Error HTTP 403)']);
  });
});
