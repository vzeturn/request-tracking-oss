# ADR 0105: Sentry error tracking for the hub, errors only and no personal data

Status: accepted (RT-0679, 2026-11-22). Off until the Worker secret `SENTRY_DSN` and the build variable `VITE_SENTRY_DSN`
are set.

## Context
Unexpected errors of the hub only reach Workers Logs (`unhandled_error`, `client-errors`): nobody is told, nothing is
grouped, and a crash in the web app is visible only when someone quotes its report id. Sentry (org `sr-l6`, project
`request-tracking`, EU region `de.sentry.io`, free plan) groups errors and alerts. The hub holds personal data
(e-mails, names, sessions, request text) and capability URLs (signed file links, alert keys, device codes), so whatever
leaves for Sentry must be scrubbed, and the free plan's quota allows errors only.

## Decision
1. **Worker** (`@sentry/cloudflare` 11.16): `src/index.ts` exports `withSentryWhenConfigured(handler)`
   (`src/observability/sentry.ts`). Without `SENTRY_DSN` every call goes to the plain handler: no SDK init, no env
   proxy, no flush, the behaviour from before. With it, the first call wraps a copy of the handler with
   `Sentry.withSentry` once per isolate. Hono answers route errors in `onError`, so they never reach the SDK's own
   catch: `onError` calls `reportError` for every non-`AppError` (4xx refusals are not reported). What is reported is
   therefore the fetch path only: unexpected errors of a route of the main app (see Known limits).
2. **Options**: `environment: 'production'`, `tracesSampleRate: 0` (errors only), no `release` (the hub has no version
   variable; the SDK reads `SENTRY_RELEASE` or a `CF_VERSION_METADATA` binding by itself if one is added later). SDK v11
   replaced `sendDefaultPii` with `dataCollection`, whose defaults collect everything: user info, cookies, bodies, query
   parameters, response headers, AI/MCP/DB/queue payloads and frame variables are all switched off, and request headers
   are limited to `user-agent` and `content-type`. The `Console` integration is left out and `beforeBreadcrumb` drops
   any `console` breadcrumb: the hub's ~400 structured logs carry request titles, channel and file names, free text no
   pattern can scrub. Worker breadcrumbs are outbound fetch calls only (URL scrubbed).
3. **Scrubber** (`beforeSend`, `src/observability/scrub.ts`, pure): keeps the request's method, its URL without query,
   fragment or user info, and the two headers; drops cookies, other headers, query string, body and user. Redacts e-mail
   addresses, phone-like numbers (9 to 15 digits, dates left alone), bearer and `token=`/`secret=` style values, known
   key prefixes, JWTs, long mixed letter-digit runs and token-looking URL path segments from the message, exception
   values, breadcrumbs and transaction name.
4. **Web** (`@sentry/react`, `web/src/observability/sentry.ts`): `initSentry()` in `main.tsx` does nothing unless the
   build has `VITE_SENTRY_DSN` (a DSN is public by design). With it, the SDK loads as a lazy 30 kB chunk (only `init`
   and `captureReactException`, via `sentrySdk.ts`), so the first paint and the initial bundle budget are untouched.
   Errors only: no tracing, no replay, no session pings, no console breadcrumbs, no click/keypress breadcrumbs (they
   name elements, which can carry a person's name); breadcrumbs are fetch/XHR calls and navigation only. Crashes a page `ErrorBoundary` catches are reported through the root's `onCaughtError`;
   uncaught ones reach the SDK through `window.onerror`. No `Sentry.ErrorBoundary`: the existing per-page boundary
   already shows the fallback.
5. **One scrubber, two copies**: `web/` may reach `src/` only through `@shared` (lint rule, and `src/shared.ts` is
   golden-guarded), so `web/src/observability/scrub.ts` is a byte-identical copy; `test/sentry.test.ts` fails on drift.
6. **`SENTRY_DSN` on `Env`** is declared by module augmentation in `src/observability/sentry.ts`, not in `src/env.ts`,
   because `env.ts` is golden-guarded and a binding the AI roles never read should not force a golden eval run.
7. **Durable Objects** (`LiveHub`, `DispatchCoordinator`) are not wrapped: `instrumentDurableObjectWithSentry` would
   run the SDK on every DO call even without a DSN, and both files are golden-guarded.
8. **Sentry MCP** (`.mcp.json`, server `sentry`, `https://mcp.sentry.dev/mcp`) lets a Claude session read the issues.

## Known limits (not reported)
- **Cron and queue jobs.** `scheduled` hands its work to `ctx.waitUntil` and returns, and `runScheduled` and
  `consumeEvents` catch and log each failing job or message themselves, so their errors stay in Workers Logs.
- **The sync API** (`/api/sync`, `src/routes/sync.ts`) has its own `onError`; its 500s do not reach `reportError`.
- **Durable Objects** (not instrumented, point 7) and other `ctx.waitUntil` background work.
- **Web errors before the lazy SDK chunk has loaded**, including a crash during the first render, are lost.

## Consequences
The Worker bundle grows by about 104 KiB gzip (1075 to 1179 KiB). Sentry becomes a processor of error reports
(docs/PRIVACY.md). The scrubber can over-redact (an IP address or a long numeric id reads as a phone number); privacy
wins over readability. Each known limit above can be closed later by an explicit `reportError` at that spot.
