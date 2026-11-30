# 0044 — Cloud sessions report through a pass and may use a cloud kit (RT-0253)

Date: 2026-11-19 · Status: accepted · Extends ADR 0043

## Context

In the first pilot (ADR 0043) a cloud session could not reach the hub: the watcher started the request for it and only
learned anything when a pull request appeared, so a stuck session held a request for up to 3 hours, and the partner saw
no tasks or progress meanwhile. Cloud sessions also had no secrets, so any work needing one (a staging database, a
third-party sandbox key) stayed on the iMac. The owner asked that cloud work report progress like any other session,
that the hub notice a stuck session sooner, that secrets be available when needed, and that the lane cover every
project.

## Decision

- **Pass.** Before launching, the watcher calls `cloud_pass {action: "issue"}`: a signed bearer
  (`cp_<id>_<exp>_<hmac>`, `FILE_LINK_SECRET`) for one request, 4 hours, one per request (re-issue replaces it).
  `/mcp/cloud` with the pass offers `get_request`, `add_task`, `update_task`, `update_progress`, `add_comment`,
  `upload_link`, `save_handoff` and `cloud_secrets`, all limited to that request and its tasks; the actor is
  "AI (cloud)". Status changes, deliver, costs and other requests are not open to it.
- **Liveness.** Every call stamps `cloud_passes.last_seen_at`. The watcher reads it (`action: "status"`) each round: no
  call for 30 minutes, or 2 hours in all, ends the run; a pull request ends it at once. Ending a run revokes the pass and
  schedules the request back to an iMac session.
- **Cloud kit.** `set_cloud_kit` stores per project the secrets allowed in the cloud, sealed with `OPS_VAULT_KEY`
  (AES-GCM, associated data `cloud-kit:<project>`), never shown back; only the names are listed. Names that look like
  deploy, admin, root, vault, signing or MCP keys are refused: deploys and production administration stay on the iMac
  under each repo's approval rules. Each read is logged (`cloud_kit_read`, names only).
- **Scope.** `cloud-lane.json` `projects` accepts `"*"`: every project whose repository is on GitHub.

## Consequences

- The partner sees tasks and progress from cloud work as it happens; a stuck session costs at most ~30 minutes.
- The pass sits in the cloud session's prompt. It is scoped to one request, short-lived and revoked at the end; the
  brief forbids printing or committing it and the kit values.
- Secrets in the cloud widen exposure (prompt injection from request text could try to exfiltrate them); the kit holds
  only what the owner chose, never deploy or admin keys, and each read is logged.

## Amendment — full cycle in the cloud (2026-11-19)

The owner asked that cloud sessions deploy themselves and that finished work never wait for a hand-over, at no added
cost (cloud sessions draw on the same plan).

- **Toolchains.** `web/public/cloud/bootstrap.sh` (served at `/cloud/bootstrap.sh`) installs what the cloud image lacks
  (.NET 10 SDK + 8.0 runtimes, Flutter, golangci-lint, templ, corepack) and the repo's dependencies. The owner may set
  `… | bash -s -- toolchains` as the environment setup script so the toolchains are cached.
- **Full cycle.** The pass also opens `set_waiting` and `deliver` (own request only). The session merges its pull
  request through the REST API (GraphQL is blocked by the cloud proxy), deploys with kit keys under the repo's own
  approval rules (owner approval where the repo requires it: `set_waiting owner` with options), verifies and delivers.
- **Deploy keys in the kit.** Fly and Cloudflare deploy tokens may be stored (app-scoped where the provider allows).
  Admin, ops-MCP, vault, root, recovery, signing and MCP keys are still refused by name.
- **Hand-over.** A delivered or owner/partner/hub-waiting request ends the run. A pull request without hand-over for
  10 minutes, a draft marked `[cần iMac]`, 30 minutes without a call or 2 hours in all hands it back; a handed-back
  request ranks first in the watcher queue for 24 hours (`cloud-handbacks.json`).
- **Routing.** Only work needing the iMac (production data or ops channels, SQL Server, on-prem devices, signed-in
  screenshots) stays here; urgent, hard, data and integration requests may go to the cloud.

Consequence: deploy tokens in the cloud widen exposure; they are scoped per app where possible, only read through a
one-request pass, and every read is logged.

## Amendment — every key the cloud needs (2026-11-20)

The owner decided ("Giao hết, kể cả khoá ký") that the iMac hands the cloud every key it needs, ops channels, MCP root
keys, admin tokens and release signing seeds included, so the iMac is needed only for what physically requires it
(Xcode/macOS builds, on-site SQL Server or devices, sign-ins bound to the owner's devices). `set_cloud_kit` no longer
filters names; the kit cap rises to 64 KB for PEM files and seeds. The exposure noted above grows accordingly: every
read stays logged (`cloud_kit_read`), the brief forbids printing the values, and the owner accepted that trade.
