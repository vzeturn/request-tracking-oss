# ADR 0144: Sentry issues feed the signal sweep, with the request id

Status: accepted (RT-1168, 2026-11-25).

## Context
Sentry (ADR 0105) tells nobody in the hub, and its events could not be tied to a log line. The hub already echoed and logged
`X-Request-Id` (`correlation.ts`), but the web app never sent one and Sentry events did not carry it.

## Decision
1. The web `call()` sends a fresh `X-Request-Id` per API call.
2. `reportError` tags the Sentry event with `request_id` from the correlation store.
3. `runSentrySweep` (`src/services/sentrySweep.ts`) runs in the 30-minute signal slot after the log leg: unresolved issues
   seen in the last hour of each project in setting `sentry_projects` (default: the hub) are filed through `fileAlert`
   under key `sentry/<project>/<short id>`; the latest event supplies the request id (validated) and up to 6 in-app frames.
   Capped at 3 new requests per sweep; nothing calls a model; off without `SENTRY_AUTH_TOKEN`.
4. `docs/OBSERVABILITY.md` holds the standard and the coverage table.

## Consequences
Other projects join by one setting once their own repos send and log the request id (one child request each). The Worker
needs the secret `SENTRY_AUTH_TOKEN` before the leg does anything.
