// Sentry error tracking of the web app (RT-0679, ADR 0105): errors only, scrubbed, loaded only when the build has a DSN.
import type { BrowserOptions } from '@sentry/react';
import type { RootOptions } from 'react-dom/client';
import { KEPT_HEADERS, scrubEvent } from './scrub';

type SentryModule = typeof import('./sentrySdk');

/** Same switches as the Worker (src/observability/sentry.ts): SDK v11 collects everything unless told otherwise. */
const NO_PERSONAL_DATA = {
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
} satisfies NonNullable<BrowserOptions['dataCollection']>;

/** Left out: release-health session pings, and console breadcrumbs (logs carry free text the scrubber cannot catch). */
const DROPPED_INTEGRATIONS = ['BrowserSession', 'Console'];

/**
 * Errors only: no tracing or replay integration is added. Breadcrumbs keep fetch/XHR calls and navigation only: a
 * click/keypress breadcrumb names the element (aria-label, title), which can carry a person's name, and a console one
 * carries whatever was logged.
 */
export function browserOptions(dsn: string): BrowserOptions {
  return {
    dsn,
    environment: 'production',
    dataCollection: NO_PERSONAL_DATA,
    integrations: (defaults) => defaults.filter((integration) => !DROPPED_INTEGRATIONS.includes(integration.name)),
    beforeBreadcrumb: (crumb) => (crumb.category === 'console' || crumb.category?.startsWith('ui.') ? null : crumb),
    beforeSend: (event) => scrubEvent(event),
  };
}

let sentry: Promise<SentryModule | null> | null = null;

/**
 * Starts error reporting when the build was given VITE_SENTRY_DSN (a DSN is public by design). Without it nothing is
 * loaded or sent. The SDK is a lazy chunk, so the first paint never waits for it and the initial bundle stays in budget.
 */
export function initSentry(
  dsn: unknown = import.meta.env.VITE_SENTRY_DSN,
  load: () => Promise<SentryModule> = () => import('./sentrySdk'),
): boolean {
  if (typeof dsn !== 'string' || dsn.trim() === '') return false;
  sentry = load()
    .then((module) => {
      module.init(browserOptions(dsn.trim()));
      return module;
    })
    .catch((error: unknown) => {
      // Reporting is optional: the app runs on, and the reason stays visible in the console.
      console.warn('Sentry error reporting not started', error);
      return null;
    });
  return true;
}

/**
 * React root options: with Sentry on, a crash a page's ErrorBoundary caught is reported too (uncaught ones reach the
 * SDK through window.onerror already). Without Sentry: none, so React keeps its defaults.
 */
export function rootErrorOptions(): RootOptions {
  const ready = sentry;
  if (!ready) return {};
  return {
    onCaughtError: (error, info) => {
      console.error(error);
      void ready.then((module) => module?.captureReactException(error, { componentStack: info.componentStack }, {
        mechanism: { handled: true, type: 'auto.function.react.error_handler' },
      }));
    },
  };
}
