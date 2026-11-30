# Observability standard and coverage (RT-1168, ADR 0144)

## The standard (every project)
1. **Sentry**: errors only, no personal data, DSN from the project's kit (`SENTRY_DSN_<PROJECT>`), scrubber on (ADR 0105).
2. **Structured log**: one JSON object per line on stdout with `level`, `event`, `route`, `status` and `request_id`.
3. **Request id**: the browser/app sends `X-Request-Id` (UUID) on each call; the backend echoes it on the response, writes it
   as `request_id` in every log line of that request and sets it as the Sentry tag `request_id`.
4. **Signal path**: the hub's sweep reads new Sentry issues (`sentrySweep.ts`, setting `sentry_projects`) and Fly logs
   (`logSweep.ts`); one request per issue, carrying the `requestId` and the in-app stack frames.

## Coverage (owner's scope, 2026-11-25: the hub and the Acme SaaS projects first)
`DSN` = a `SENTRY_DSN_*` secret exists in the cloud kit. `ID` and `JSON` are only ticked where the code was read; the other
repos are not yet checked and are listed as work, one child request per repo.

| Project | DSN in kit | Request id end to end | JSON log | Sweep reads Sentry |
|---|---|---|---|---|
| request-tracking (hub) | yes | yes (web sends, Worker echoes, logs and Sentry tag it) | yes | yes (default map) |
| sea-pms | yes | web+edge slice merged 27/11 (acme-pms #797: `X-Request-Id` sent, Sentry tag); BE not checked | scrubber merged; BE JSON not checked | yes (in `sentry_projects`) |
| acme-checkin | yes | agent slice merged 27/11 (acme-checkinonline #241, shared scrubber); web already had Sentry | agent: not checked | add to `sentry_projects` |
| acme-einvoice | yes | Rust agent `errtrack` merged 28/11 (acme-einvoice #165, DSN from env `SENTRY_DSN`) but not shipped: the Rust agent has no release path yet (ships with the dl-agent einvoice module); Go server already had Sentry | agent JSON logs | yes (in `sentry_projects`) |
| acme-inventory | yes | merged 28/11 (acme-inventory #28: `X-Request-Id` echo, `request_id` log property and Sentry tag, JSON console logs) | yes | yes (in `sentry_projects`) |
| acme-shiftWork | yes | merged 28/11 (acme-shiftwork #8: `X-Request-Id` echo, `request_id` on every log line and as Sentry tag) | yes (pino) | yes (in `sentry_projects`) |
| acme-bfcheck | yes | not applicable: WPF desktop app, no HTTP surface | no | no (no Sentry in the app) |
| pad-order | yes | merged 28/11 (acme-pad-order #551: API `request_id` log property + Sentry tag; Rust agent sends `X-Request-Id`, reports Error+ to Sentry when `SENTRY_DSN` is set) | yes | yes (in `sentry_projects`) |
| spa-membership, harbor-membership, store-pos, sr-vigil, site-backup, wifi-hub, design-hub, channel-link-sync, ad-manager, adms-attendance | yes | out of scope for now (harbor-membership baseline merged 27/11) | out of scope for now | no |

Also merged 27/11 (acme-harbor-membership #677 portal + agent .NET Sentry baseline, #678 guest app Sentry, off unless DSN set).
Status 28/11: all repo slices merged (einvoice, shiftwork, inventory, pad-order); deploy and the end-to-end test event are tracked on RT-1168.

Turning a project on: set `sentry_projects` to `{"<rt project id>":"<sentry project slug>"}` (the hub itself is the default)
and the Worker secrets `SENTRY_AUTH_TOKEN` (and optionally `SENTRY_ORG`, `SENTRY_URL`).
