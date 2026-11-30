# ADR 0138: Post-release safety net (synthetic probes, Sentry RUM, canary decision)

- Status: accepted (2026-11-24, RT-1050 slice F).

## Context

Delivery verification (slices A-C, G) checks a result before hand-over. Nothing watches what happens after the deploy: a
regression that real users hit becomes work only when somebody reports it. The hub already has Sentry for its own Worker
(ADR 0105), signed deploy evidence bundles (ADR 0075) and an incident-first request flow.

## Decision

- **Watch.** Table `post_release_watch` (migration 0125), one row per (request, deploy commit): state `watching` |
  `healthy` | `regressed` | `rolled_back` | `expired`, `window_minutes` (5-1440, default 60), `baseline_error_rate`
  (Sentry events per hour in the 24 h before the release), release/start/expiry times, check counters, the last
  evidence, the rollback plan and the incident request. `expired` is one state beyond the brief: a window that ended with
  no usable signal (no probe configured and Sentry unreachable) is NOT reported healthy.
- **Start.** `start_post_release_watch {id}` for a delivered or accepted request; the deploy is the project's signed
  deploy bundle linked to the request (not older than 24 h), or an explicit `deploy_ref`. The cron job also starts one
  watch per fresh deploy bundle (lowest linked delivered request id) when the project has an active probe or Sentry is
  configured. Idempotent per (request, deploy).
- **Signals.** `synthetic_probes` (project, https URL, expect_status, interval 1-60 min, active; max 10 active per
  project), set with `set_synthetic_probe` (owner/agent; denied to cloud passes like `upsert_verifier`). A probe is an
  unauthenticated GET, `redirect: manual`, 8 s timeout, two attempts per check; URLs must be public https host names
  (no credentials, no secret-looking query, no IP literal, no local/internal names), so the Worker cannot be pointed at
  its own network. Sentry RUM: `SENTRY_AUTH_TOKEN` and `SENTRY_ORG` (optional Worker secrets, `SENTRY_URL` defaults to
  https://de.sentry.io; declared in `postReleaseSignals.ts` because `src/env.ts` is golden-guarded). The Sentry project slug is the hub project id
  unless the setting `post_release_sentry_project.<id>` says otherwise. Two reads: issues whose `firstSeen` is after the
  release, and project event counts since the release (and the 24 h baseline at start). The stats call is approximate on
  bucket edges and was not exercised against the live API in this session (no token); tests use an injected fetch.
- **Canary decision (pure, `decideCanary`).** `regressed` when any of: a probe failed in at least `probe_streak_min`
  (2) consecutive checks; more than `new_issue_limit` (0) new Sentry issues with at least `new_issue_min_events` (3)
  events; or events since release >= `error_min_events` (10) and the hourly rate is strictly above
  `baseline * error_factor` (2; elapsed time is floored at 5 minutes). Otherwise `healthy` (for this check). Thresholds
  are overridable with the JSON setting `post_release_thresholds`; invalid keys keep their defaults. A Sentry failure
  is "no signal", never a regression and never healthy evidence.
- **Terminal states.** The watch ends `healthy` at the final check after its window, `expired` when that window had no
  signal, `regressed` on a verdict. A watch past window + 60 min grace is closed `expired` without a check, whatever
  stopped the checks, so nothing stays `watching`.
- **Regression.** The watch is claimed with a guarded UPDATE (`WHERE state = 'watching'`, changed rows must be 1) so
  concurrent ticks settle it once. The winner files ONE incident through `createRequest` (type bug, severity critical,
  priority urgent, origin `ai_upgrade` with `approveNow`, origin key `post_release:<project>:<commit>`, so a second
  watch of the same deploy, a retry or a crash reuses it) with the evidence: probe failures, Sentry issue ids and links,
  rate, rollback plan. If filing fails the watch stays `regressed` without an incident; the tick retries up to 5 times
  and throws so the failure is recorded as a job failure.
- **Rollback is a decision, not an action.** The Worker holds no Fly or Cloudflare deploy keys and must not roll back.
  `auto` here means the hub decides and files the plan automatically. The `rollback_plan` (in `post_release_status` and
  the incident) names the previous signed deploy of the project, its Cloudflare version id (the provenance statement's
  invocation id) and a Fly release when the statement carries a `fly-release` byproduct (today's evidence has the
  Cloudflare version only), plus the commands. Execution is by the deploying session or the iMac, which then records it
  with `confirm_rollback` (regressed -> rolled_back, guarded and row-count checked).
- **Cron.** One job `post_release_watch` in `runScheduled` (not pausable: no AI call, it only observes and files).
- **MCP tools** (owner/agent only): `start_post_release_watch {id, window_minutes?, deploy_ref?}`,
  `post_release_status {id | project}`, `run_post_release_check {id}`, `confirm_rollback {id}`,
  `set_synthetic_probe {project, url, expect_status?, interval_minutes?, active?}`. A cloud pass cannot call `set_synthetic_probe`
  or `confirm_rollback` (cloud DENIED): the session that deployed must not mark its own regression as rolled back; the owner or
  the iMac confirms.

## Consequences

- No new paid service; Sentry free tier and plain fetches only.
- The incident reuses origin `ai_upgrade` (approved at once); it therefore counts toward the daily `ai_upgrade` cap of
  `request_upgrade` and is skipped by triage. A dedicated origin would need a change in `requests.ts`.
- Probes cover public, unauthenticated endpoints only; login-gated flows stay with the verifier registry (ADR 0124).
- `test/d1.ts` lists migrations by hand: add `0125_post_release.sql` there when merging (the new test applies the
  migration itself when it is missing, and passes either way).
