// Sentry error tracking (RT-0679, ADR 0105): the scrubber, the Worker wiring with and without a DSN, the web init.
import { readFileSync } from 'node:fs';
import { afterAll, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';

vi.mock('@sentry/cloudflare', async (importOriginal) => {
  const real = await importOriginal<typeof import('@sentry/cloudflare')>();
  return { ...real, withSentry: vi.fn(real.withSentry), captureException: vi.fn(real.captureException) };
});

import * as Sentry from '@sentry/cloudflare';
import type { ErrorEvent } from '@sentry/cloudflare';
import worker, { app } from '../src/index';
import { redactText, scrubEvent, scrubUrl } from '../src/observability/scrub';
import { NO_PERSONAL_DATA, sentryOptions, withSentryWhenConfigured } from '../src/observability/sentry';
import * as webScrub from '../web/src/observability/scrub';
import { browserOptions, initSentry, rootErrorOptions } from '../web/src/observability/sentry';
import { testEnv } from './d1';

const DSN = 'https://public@o0.ingest.de.sentry.io/0';
const read = (path: string): string => readFileSync(new URL(path, import.meta.url), 'utf8');

/** Every secret or personal value the samples carry; none may survive the scrubber. */
const SECRETS = [
  'nguyen.van.a@example.com', 'owner@example.com', '0901 234 567', '+84 90 123 4567', 'rt_session=s3cr3t', 's3cr3t',
  'abc.DEF-123_xyz', 'rtk_live_123', 'eyJhbGciOiJIUzI1NiJ9', 'sk-ant-api03-AbCdEf123456', '9f8e7d6c5b4a39281706f5e4d3c2b1a0',
  'next=/x', 'token=abc', 'AbCdEfGhIjKlMnOpQrStUvWxYz0123456789', 'hunter2', '203.0.113.9',
  'Q2xhdWRlUnVsZXMxMjM0NTY3ODkwYWJjZGVm',
];

function sampleEvent(): ErrorEvent {
  return {
    type: undefined,
    message: 'Mail to nguyen.van.a@example.com failed, call 0901 234 567 or +84 90 123 4567',
    transaction: 'POST /hooks/alerts/sea-pms/Q2xhdWRlUnVsZXMxMjM0NTY3ODkwYWJjZGVm',
    exception: { values: [{ type: 'Error', value: 'Discord said 401 for Bearer abc.DEF-123_xyz; RT_MCP_TOKEN=rtk_live_123; '
      + 'jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2ln; key sk-ant-api03-AbCdEf123456; '
      + 'link https://rt.hubsite.example/device/9f8e7d6c5b4a39281706f5e4d3c2b1a0?next=/x' }] },
    breadcrumbs: [
      { category: 'console', message: '{"event":"login","email":"owner@example.com"}', data: { arguments: ['token=abc', { password: 'hunter2' }], logger: 'console' } },
      { category: 'fetch', data: { method: 'POST', status_code: 500, url: 'https://discord.com/api/webhooks/123456789012345678/AbCdEfGhIjKlMnOpQrStUvWxYz0123456789?wait=true' } },
    ],
    request: {
      url: 'https://rt.hubsite.example/api/requests/679?token=abc#top',
      method: 'POST',
      headers: { Cookie: 'rt_session=s3cr3t', Authorization: 'Bearer abc.DEF-123_xyz', 'User-Agent': 'Mozilla/5.0', 'Content-Type': 'application/json', Referer: 'https://rt.hubsite.example/?token=abc' },
      cookies: { rt_session: 's3cr3t' },
      query_string: 'token=abc',
      data: '{"password":"hunter2"}',
      env: { REMOTE_ADDR: '203.0.113.9' },
    },
    user: { email: 'owner@example.com', ip_address: '203.0.113.9' },
  };
}

describe('scrubEvent (B)', () => {
  it('keeps only the method, the bare URL and the allowlisted headers of the request, and drops the user', () => {
    const event = scrubEvent(sampleEvent());
    expect(event.request).toEqual({
      url: 'https://rt.hubsite.example/api/requests/679',
      method: 'POST',
      headers: { 'User-Agent': 'Mozilla/5.0', 'Content-Type': 'application/json' },
    });
    expect(event).not.toHaveProperty('user');
  });

  it('redacts e-mails, phone numbers and tokens from the message, exception values, breadcrumbs and transaction', () => {
    const event = scrubEvent(sampleEvent());
    const sent = JSON.stringify(event);
    for (const secret of SECRETS) expect(sent).not.toContain(secret);
    expect(event.message).toBe('Mail to [email] failed, call [phone] or [phone]');
    expect(event.exception?.values?.[0]?.value).toBe(
      'Discord said 401 for Bearer [token]; RT_MCP_TOKEN=[redacted]; jwt [token]; key [token]; link https://rt.hubsite.example/device/[redacted]',
    );
    expect(event.transaction).toBe('POST /hooks/alerts/sea-pms/[token]');
    expect(event.breadcrumbs?.[0]).toEqual({
      category: 'console', message: '{"event":"login","email":"[email]"}',
      data: { arguments: ['token=[redacted]', { password: '[redacted]' }], logger: 'console' },
    });
    expect(event.breadcrumbs?.[1]?.data).toEqual({ method: 'POST', status_code: 500, url: 'https://discord.com/api/webhooks/[redacted]/[redacted]' });
  });

  it('leaves dates, request numbers, counts and route words readable', () => {
    const text = 'RT-0679 at 2026-11-22 10:00:05, input_tokens: 1234, signal: high, status 503, (reading \'requestIdempotencyKey\')';
    expect(redactText(text)).toBe(text);
    expect(scrubUrl('https://rt.hubsite.example/.well-known/openid-configuration')).toBe('https://rt.hubsite.example/.well-known/openid-configuration');
    expect(scrubUrl('https://user:pw@rt.hubsite.example/f/12/AbCdEfGhIjKlMnOpQrSt?x=1#y')).toBe('https://rt.hubsite.example/f/12/[redacted]');
  });

  it('is the same file in the web app, so both sides scrub alike', () => {
    expect(read('../web/src/observability/scrub.ts')).toBe(read('../src/observability/scrub.ts'));
    expect(webScrub.scrubEvent(sampleEvent())).toEqual(scrubEvent(sampleEvent()));
  });
});

/** A request that reaches a route and throws a plain Error there (the body is not JSON): Hono's onError answers 500. */
const failingRequest = (): Request => new Request('https://rt.hubsite.example/api/ingest/ai-usage?token=abc', {
  method: 'POST',
  headers: { authorization: 'Bearer ingest-token', cookie: 'rt_session=s3cr3t', 'content-type': 'application/json', 'user-agent': 'vitest' },
  body: '{"owner":"owner@example.com", not json',
});

function executionContext(): { ctx: ExecutionContext; settled: () => Promise<unknown> } {
  const work: Promise<unknown>[] = [];
  const ctx = { waitUntil: (promise: Promise<unknown>) => { work.push(promise); }, passThroughOnException: () => undefined, props: {} };
  return { ctx: ctx as unknown as ExecutionContext, settled: () => Promise.allSettled(work) };
}

describe('the Worker without SENTRY_DSN (A)', () => {
  beforeEach(() => vi.clearAllMocks());

  it('answers as before and never touches the SDK', async () => {
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { ctx } = executionContext();
    const health = await worker.fetch(new Request('https://rt.hubsite.example/healthz'), testEnv(), ctx);
    expect(health.status).toBe(200);
    expect(await health.json()).toEqual({ ok: true, d1: 'ok' });
    const failed = await worker.fetch(failingRequest(), testEnv(), ctx);
    expect(failed.status).toBe(500);
    expect(await failed.json()).toMatchObject({ code: 'INTERNAL' });
    expect(errorLog).toHaveBeenCalled();
    expect(Sentry.withSentry).not.toHaveBeenCalled();
    expect(Sentry.captureException).not.toHaveBeenCalled();
    expect(Sentry.getClient()).toBeUndefined();
    errorLog.mockRestore();
  });

  it('does not even build the options', async () => {
    const optionsOf = vi.fn(sentryOptions);
    const plain = withSentryWhenConfigured({ fetch: app.fetch, scheduled: vi.fn(), queue: vi.fn(async () => undefined) }, optionsOf);
    const { ctx } = executionContext();
    expect((await plain.fetch(new Request('https://rt.hubsite.example/healthz'), testEnv(), ctx)).status).toBe(200);
    expect(optionsOf).not.toHaveBeenCalled();
    expect(Sentry.withSentry).not.toHaveBeenCalled();
  });
});

describe('the Worker with SENTRY_DSN (C)', () => {
  beforeEach(() => vi.clearAllMocks());
  afterAll(async () => { await Sentry.close(); });

  it('sets errors-only, no-personal-data options with the scrubber as beforeSend', () => {
    const options = sentryOptions(testEnv({ SENTRY_DSN: DSN }));
    expect(options).toMatchObject({ dsn: DSN, environment: 'production', tracesSampleRate: 0, dataCollection: NO_PERSONAL_DATA });
    expect(options).not.toHaveProperty('release');
    expect(NO_PERSONAL_DATA).toMatchObject({
      userInfo: false, cookies: false, httpBodies: [], urlQueryParams: false, stackFrameVariables: false,
      httpHeaders: { request: { allow: ['user-agent', 'content-type'] }, response: false },
    });
    const event = options.beforeSend?.(sampleEvent(), {}) as ErrorEvent;
    expect(event).not.toHaveProperty('user');
    expect(event.request?.headers).toEqual({ 'User-Agent': 'Mozilla/5.0', 'Content-Type': 'application/json' });
    const defaults = [{ name: 'Dedupe' }, { name: 'Console' }, { name: 'Fetch' }];
    expect((options.integrations as (all: typeof defaults) => typeof defaults)(defaults).map((i) => i.name)).toEqual(['Dedupe', 'Fetch']);
    expect(options.beforeBreadcrumb?.({ category: 'console', message: '{"title":"Khách Nguyễn Văn A"}' })).toBeNull();
    expect(options.beforeBreadcrumb?.({ category: 'fetch', data: { url: 'https://discord.com/api' } })).not.toBeNull();
  });

  it('captures an unhandled route error exactly once, scrubbed, without console breadcrumbs (no network)', async () => {
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const infoLog = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const envelopes: unknown[] = [];
    const transport = () => ({ send: async (envelope: unknown) => { envelopes.push(envelope); return {}; }, flush: async () => true });
    // A structured log with free text (a request title naming a person) runs in the request before the error.
    const fetchWithLog: typeof app.fetch = (request, env, ctx) => {
      console.log(JSON.stringify({ event: 'request_titled', title: 'Khách Nguyễn Văn A đặt phòng' }));
      return app.fetch(request, env, ctx);
    };
    const instrumented = withSentryWhenConfigured(
      { fetch: fetchWithLog, scheduled: vi.fn(), queue: vi.fn(async () => undefined) },
      (env) => ({ ...sentryOptions(env), transport }),
    );
    const { ctx, settled } = executionContext();
    const res = await instrumented.fetch(failingRequest(), testEnv({ SENTRY_DSN: DSN }), ctx);
    await settled();
    await Sentry.flush(2000);

    expect(res.status).toBe(500);
    expect(await res.json()).toMatchObject({ code: 'INTERNAL' });
    expect(Sentry.withSentry).toHaveBeenCalledTimes(1);
    expect(Sentry.captureException).toHaveBeenCalledTimes(1);
    const events = envelopes.flatMap((envelope) => (envelope as [unknown, Array<[{ type: string }, ErrorEvent]>])[1])
      .filter(([header]) => header.type === 'event').map(([, payload]) => payload);
    expect(events).toHaveLength(1);
    const [event] = events as [ErrorEvent];
    expect(event.environment).toBe('production');
    expect(event.exception?.values?.[0]?.mechanism).toMatchObject({ handled: false, type: 'auto.http.hono.on_error' });
    expect(event.tags?.request_id).toMatch(/^[A-Za-z0-9_.:-]{8,128}$/); // RT-1168: the log correlation id travels with the issue
    expect(event.request?.url).toBe('https://rt.hubsite.example/api/ingest/ai-usage');
    expect(Object.keys(event.request?.headers ?? {}).map((name) => name.toLowerCase()).sort()).toEqual(['content-type', 'user-agent']);
    expect(event.request).not.toHaveProperty('cookies');
    expect(event.request).not.toHaveProperty('query_string');
    expect(event.request).not.toHaveProperty('data');
    expect(event).not.toHaveProperty('user');
    expect(JSON.stringify(event)).not.toMatch(/s3cr3t|ingest-token|owner@example\.com|token=abc/);
    expect(infoLog).toHaveBeenCalledTimes(1);
    expect(errorLog).toHaveBeenCalled();
    expect((event.breadcrumbs ?? []).filter((crumb) => crumb.category === 'console')).toEqual([]);
    expect(JSON.stringify(event)).not.toMatch(/Nguyễn Văn A|request_titled|unhandled_error/);
    infoLog.mockRestore();
    errorLog.mockRestore();
  });

  it('does not report an expected refusal (AppError)', async () => {
    const instrumented = withSentryWhenConfigured(
      { fetch: app.fetch, scheduled: vi.fn(), queue: vi.fn(async () => undefined) },
      (env) => ({ ...sentryOptions(env), transport: () => ({ send: async () => ({}), flush: async () => true }) }),
    );
    const { ctx, settled } = executionContext();
    const res = await instrumented.fetch(new Request('https://rt.hubsite.example/api/requests'), testEnv({ SENTRY_DSN: DSN }), ctx);
    await settled();
    expect(res.status).toBe(401);
    expect(Sentry.captureException).not.toHaveBeenCalled();
  });
});

describe('the web app (D)', () => {
  it('starts nothing without VITE_SENTRY_DSN', () => {
    // undefined falls back to the build env: blank it so a shell exporting VITE_SENTRY_DSN for the deploy build passes too.
    vi.stubEnv('VITE_SENTRY_DSN', '');
    onTestFinished(() => { vi.unstubAllEnvs(); });
    const load = vi.fn();
    expect(initSentry(undefined, load)).toBe(false);
    expect(initSentry('', load)).toBe(false);
    expect(initSentry('   ', load)).toBe(false);
    expect(initSentry()).toBe(false);
    expect(load).not.toHaveBeenCalled();
    expect(rootErrorOptions()).toEqual({});
  });

  it('uses errors-only, scrubbed options', () => {
    const options = browserOptions(DSN);
    expect(options).toMatchObject({ dsn: DSN, environment: 'production', dataCollection: NO_PERSONAL_DATA });
    expect(options).not.toHaveProperty('tracesSampleRate');
    const defaults = [{ name: 'GlobalHandlers' }, { name: 'BrowserSession' }, { name: 'Console' }, { name: 'Breadcrumbs' }];
    expect((options.integrations as (all: typeof defaults) => typeof defaults)(defaults).map((i) => i.name)).toEqual(['GlobalHandlers', 'Breadcrumbs']);
    expect(options.beforeBreadcrumb?.({ category: 'ui.click', message: 'button[aria-label="Nguyễn Văn A"]' })).toBeNull();
    expect(options.beforeBreadcrumb?.({ category: 'console', message: 'Khách Nguyễn Văn A', data: { logger: 'console' } })).toBeNull();
    expect(options.beforeBreadcrumb?.({ category: 'fetch', data: { url: '/api/requests/679' } })).not.toBeNull();
    expect(options.beforeBreadcrumb?.({ category: 'navigation', data: { to: '/requests/679' } })).not.toBeNull();
    expect(options.beforeSend?.(sampleEvent(), {})).not.toHaveProperty('user');
  });

  it('loads the SDK once with a DSN and reports crashes a page boundary caught', async () => {
    const fake = { init: vi.fn(), captureReactException: vi.fn() };
    const load = vi.fn(async () => fake as unknown as typeof import('../web/src/observability/sentrySdk'));
    expect(initSentry(` ${DSN} `, load)).toBe(true);
    expect(load).toHaveBeenCalledTimes(1);
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const error = new Error('render failed');
    rootErrorOptions().onCaughtError?.(error, { componentStack: '\n at Page' });
    await vi.waitFor(() => expect(fake.captureReactException).toHaveBeenCalledTimes(1));
    expect(fake.init).toHaveBeenCalledWith(expect.objectContaining({ dsn: DSN, environment: 'production' }));
    expect(fake.captureReactException).toHaveBeenCalledWith(error, { componentStack: '\n at Page' }, expect.objectContaining({ mechanism: expect.objectContaining({ handled: true }) }));
    expect(errorLog).toHaveBeenCalledWith(error);
    errorLog.mockRestore();
  });

  it('keeps the app running when the SDK chunk cannot load', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    expect(initSentry(DSN, () => Promise.reject(new Error('chunk 404')))).toBe(true);
    await vi.waitFor(() => expect(warn).toHaveBeenCalledWith('Sentry error reporting not started', expect.any(Error)));
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(() => rootErrorOptions().onCaughtError?.(new Error('x'), {})).not.toThrow();
    errorLog.mockRestore();
    warn.mockRestore();
  });
});
