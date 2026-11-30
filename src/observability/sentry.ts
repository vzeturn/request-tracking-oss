// Sentry error tracking of the Worker (RT-0679, ADR 0105): errors only, scrubbed, and nothing at all without a DSN.
import * as Sentry from '@sentry/cloudflare';
import type { Env } from '../env';
import { currentRequestId } from '../services/correlation';
import { KEPT_HEADERS, scrubEvent } from './scrub';

// Declared here, not in src/env.ts: env.ts is a golden-set guarded file (scripts/golden-gate.mjs), and a binding the
// AI roles never read should not force a golden eval run.
declare module '../env' {
  interface Env {
    /** Sentry DSN (Worker secret; org sr-l6, project request-tracking, region de): set = errors go to Sentry, unset = no SDK. */
    SENTRY_DSN?: string;
  }
}

/** The Worker's entry points as src/index.ts exports them. */
export type WorkerHandler = Required<Pick<ExportedHandler<Env>, 'fetch' | 'scheduled' | 'queue'>>;
export type SentryOptionsOf = (env: Env) => Sentry.CloudflareOptions;

/**
 * SDK v11 replaced `sendDefaultPii` with per-category collection, and its defaults collect everything: every personal
 * category is switched off at the source here; the scrubber (beforeSend) is the second line.
 */
export const NO_PERSONAL_DATA = {
  userInfo: false,
  cookies: false,
  httpHeaders: { request: { allow: [...KEPT_HEADERS] }, response: false },
  httpBodies: [],
  urlQueryParams: false,
  graphQL: { document: false, variables: false },
  genAI: { inputs: false, outputs: false },
  mcp: { inputs: false, outputs: false },
  databaseQueryData: false,
  queues: false,
  stackFrameVariables: false,
} satisfies NonNullable<Sentry.CloudflareOptions['dataCollection']>;

/**
 * The hub's ~400 structured console logs carry request titles, channel and file names: free text the scrubber's
 * patterns cannot catch. So no console breadcrumbs: the integration is left out, and beforeBreadcrumb drops any that
 * still arrive.
 */
const isConsoleBreadcrumb = (crumb: Sentry.Breadcrumb): boolean => crumb.category === 'console';

/**
 * SDK options: errors only (no traces, free plan quota), no personal data, every event through the scrubber.
 * No release: the hub has no version variable or CF_VERSION_METADATA binding (the SDK would read either by itself).
 */
export function sentryOptions(env: Env): Sentry.CloudflareOptions {
  return {
    dsn: env.SENTRY_DSN,
    environment: 'production',
    tracesSampleRate: 0,
    dataCollection: NO_PERSONAL_DATA,
    integrations: (defaults) => defaults.filter((integration) => integration.name !== 'Console'),
    beforeBreadcrumb: (crumb) => (isConsoleBreadcrumb(crumb) ? null : crumb),
    beforeSend: (event) => scrubEvent(event),
  };
}

/**
 * The handler with Sentry only when SENTRY_DSN is set. Without it every call goes straight to the plain handler: no
 * SDK init, no env proxy, no flush, the behaviour from before RT-0679. With it, the first call wraps a copy of the
 * handler once per isolate (withSentry instruments the object it is given in place, so the plain one stays plain).
 */
export function withSentryWhenConfigured(handler: WorkerHandler, optionsOf: SentryOptionsOf = sentryOptions): WorkerHandler {
  let instrumented: WorkerHandler | undefined;
  const pick = (env: Env): WorkerHandler => (env.SENTRY_DSN ? (instrumented ??= Sentry.withSentry(optionsOf, { ...handler })) : handler);
  return {
    fetch: (request, env, ctx) => pick(env).fetch(request, env, ctx),
    scheduled: (controller, env, ctx) => pick(env).scheduled(controller, env, ctx),
    queue: (batch, env, ctx) => pick(env).queue(batch, env, ctx),
  };
}

/**
 * Reports an unexpected error the Hono onError answered with a 500 (Hono never lets it reach withSentry's own catch).
 * Without SENTRY_DSN this makes no SDK call.
 */
export function reportError(env: Env, error: unknown): void {
  if (!env.SENTRY_DSN) return;
  // RT-1168: the request id (X-Request-Id, the same one in the logs) is a tag, so a Sentry issue leads to its log lines.
  Sentry.withScope((scope) => {
    const id = currentRequestId();
    if (id) scope.setTag('request_id', id);
    Sentry.captureException(error, { mechanism: { handled: false, type: 'auto.http.hono.on_error' } });
  });
}
