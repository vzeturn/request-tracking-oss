# ADR 0070: The hub owns every project's problems; no Discord alerts

Date: 2026-11-21 · Status: accepted · Request: RT-0484 · Amends: ADR 0046, RT-0275

## Context
Products posted their operational alerts to Discord channels (directly, or through the hub's alert hook which forwarded
them), and request cards went to one Discord channel per project. Nobody needs to read those channels: the owner wants
the hub to receive every project's signals, judge them and have them settled end to end by AI.

## Decision
- **Alert hook, no forward.** `POST /hooks/alerts/<project>/<key>` takes plain JSON `{severity, title, text, tenant}`
  (or the old Discord shape). Warning/critical open one approved incident request per fingerprint (repeats counted on
  it); info is only logged. Nothing is forwarded to Discord; `set_alert_hook` no longer takes a forward URL and
  existing forward ciphers are cleared (migration 0073).
- **Signal sweep.** Every 30 minutes the hub opens each project's ops console (from `handover_project`) over MCP itself
  and calls up to three read tools whose names say health/status/alert/error/selftest and need no arguments. When the
  readings changed (digits aside) or six hours passed, a cheap model (`signals.judge`, health budget) names the real
  problems; each goes through the alert path. A console unreadable two sweeps running is itself an incident.
- **Discord is for people only.** Project channels are cleared (`projects.discord_channel_id` NULL, cards fall back to
  the organisation's channel) and deleted with the `discord_channels` tool, which never deletes a channel RT uses.
- Products that posted to Discord webhooks switch to their hub hook URL (one request per project).

## Consequences
- Every problem is a request with an owner, a session and a delivery, not a message that scrolls away.
- A project without an ops console, or without health-like read tools, is only covered by its hook; handovers should
  expose a no-argument health tool.
- The sweep's cost is bounded by change detection and the shared health budget.

## Amendment (RT-0711): time-boxed mutes per tenant or branch
- A known condition outside remote reach (a branch machine switched off at the shop) re-raised its incident every sweep.
  MCP `signal_mute` (owner or agents) mutes a project's warning/critical alerts for one tenant or branch code, optionally
  one signal key, with a reason and an expiry (default 24 h, at most 30 days); table `signal_mutes` (migration 0104).
- The check sits in `fileAlert`, so it covers both the sweep and the product hook. A muted alert opens no incident and
  adds no comment: it is logged as `alert_muted` and counted on the mute (`hits`, `last_hit_at`); the sweep log carries
  `muted`. A mute matches when the alert's tenant is, or its tenant or title names as a whole word, the code (3+ characters; KHO-CN173 does not match KHO-CN1730).
- Expiry is checked on every alert, so a mute ends by itself with no clean-up job; `end` stops one early; rows stay for
  history. A mute does not end when the branch syncs again: pick a short expiry and extend it if needed.

## Amendment (RT-0728): one row per cause, quiet alerts close
- Goal "active alerts (7d)" counted every `alert_incidents` row, so one cause filed under several fingerprints (a
  reworded title, another id, hash or time in it, a judge `same_as` link that added a second row) counted several times,
  and a condition that stopped days ago kept counting for 7 days.
- **Merge key** (`src/services/alertKeys.ts`, column `merge_key`, migration 0105): alert kind + object + tenant. The
  kind is the alert's `kind:` (or `signal:`) line when it has one, else the title normalised (case, accents, numbers,
  uuids/hashes, times, punctuation, emoji); the object is its `endpoint:`/`route:`/`path:`/`url:`/`module:`/... line,
  or the normalised title when a `kind:` line has no object (one kind covers several causes); the tenant is compared
  exactly. A title with no Latin letter left keeps its fingerprint as key (matches only itself). A fingerprint seen for
  the first time folds onto the row with the same key, the one whose request is open first, else the newest
  (`merged_into`, `closed_reason = 'merged'`): its alerts count on that row and its incident. Two tenants or two kinds
  never merge. Signal fingerprints keep their meaning (one row per project + signal key, RT-0574); a `same_as` link
  now folds onto the incident's row instead of adding one. The fingerprint itself is unchanged, so rows filed before
  keep matching; the maintenance pass rebuilds their keys from the fingerprint and folds rows with the same key, never
  two rows that each track a different open request, and never rows that only share a request.
- **Quiet window**: the cron job `alert_maintenance` (job list in `ops.ts`, after `signal_sweep`, once per 30-minute
  slot) closes an active row whose last alert is older than the window when its request is closed (`resolved`) or it
  has none (`quiet`). While the request is still open the row waits for the open window, quiet window × factor
  (`quiet`), so a fault reported once and still held open by someone does not drop out after three days. Settings:
  `alert_quiet_hours` (default **72**, clamped to 12..720; `alert_quiet_hours:<project>` overrides it for one project)
  and `alert_quiet_open_factor` (default **4**, i.e. 12 days, clamped to 1..10). It is a quiet window, not an age
  cutoff: a row that keeps firing never closes, and the minimum stays above twice the sweep's 6-hour re-judge interval
  so a persisting problem always recurs inside it.
- Closed and folded rows leave the goal metric `active_alerts_7d` and `alert_list` (which reports them as
  `closed_in_window`); the judge's open incidents still list every request that is open, closed row or not. The trend
  scan's "new incidents per day" leaves out folded rows only. Nothing is deleted and no request is touched: the next
  alert of a closed row clears the flags and goes through the intake as before (repeat on the open request, or a new
  request naming the closed one). A failed reopen restores the row instead of deleting it.
- **Deploy**: `pnpm run deploy` refuses to ship while the remote D1 lacks any migration of `migrations/`
  (`scripts/migration-gate.mjs`, `wrangler d1 migrations list rt-db --remote`); run `pnpm db:migrate` first.

- RT-0795: `signal_sweep_log` (last 24 sweeps in setting `signal_sweep_log`, plus mutes with hits) and `deploy_log` (Worker version metadata, history in setting `deploy_log`) are read-only tools on `/mcp/inspect` and the hub MCP; owner and agents only on the hub MCP.

## Amendment (RT-1012): the sweep also reads PMS error logs
- Nobody should have to report a PMS error. In the same 30-minute slot, after the console leg, `runLogSweep`
  (`src/services/logSweep.ts`, pure parsing in `logSignals.ts`) reads the recent Fly logs (`GET api.fly.io/api/v1/apps/<app>/logs`)
  of the apps registered for the watched projects. No model is called, no new secret: it uses the read-only org token
  already held for the infrastructure review (`FLY_METRICS_TOKENS`, ADR 0026); unset means the leg is off.
- **Sources** are rows of `infra_apps` (roles `app` and `demo`) of the projects in setting `log_sweep_projects` (comma list,
  default `sea-pms`, `off` disables). Migration 0111 registers the demo API `acme-pms-cloudtest`. **Production PMS apps
  are added the same way** (`INSERT INTO infra_apps (app, fly_org, project_id, role) VALUES (..., 'sea-pms', 'app')`);
  their names are not in this repo. At most 8 apps per sweep, 300 newest lines each; a per-app cursor (setting
  `log_sweep_state`) skips lines already seen.
- **Signal** = a line whose level is error/fatal/critical (Fly's level or the JSON line's), an HTTP 5xx, or a reason listed in
  setting `log_sweep_reasons` (empty by default since RT-1091: the designed agent-tenant refusals are info lines; list `AGENT_TENANT_UNSUPPORTED` to watch it again, also on a non-error line). **Fingerprint** =
  `logs/<app>/<route or code>/<reason, else http_<status>, else error>`: method kept, query dropped, numeric/uuid/hex path
  segments become `_id`, so one repeating error is one key. It goes through `fileAlert` as the alert's `signal`: a new key opens one
  approved incident request for the project, a repeat counts on the open request (comment at most hourly), and a key whose
  request was closed opens a new one when the error returns. Mutes (RT-0711) apply as for any alert.
- **Caps**: 10 signals handled per sweep (most frequent first), 3 new requests per sweep and 10 per project per day (repeats of an
  open request never count against them; the existing 20/day alert cap still applies). A capped signal is logged
  (`log_signal_capped`) and returns on the next sweep only if the error recurs. Severity is warning, critical from 20 lines in one sweep.
- An app whose log is unreadable two sweeps running (token refused, no logs permission) is itself an incident
  (`logs/<app>/read_failed`), like an unreachable console. If the org token cannot read logs the owner must supply one that can
  (`fly tokens create readonly -o <org>` or an org token) in `FLY_METRICS_TOKENS`; nothing else needs configuring.
- Limits: Fly's log API returns only a short recent window per call, so a very busy app can lose lines between sweeps;
  the sweep log (`signal_sweep_log`) shows `logs` filings with the rest.
- Cursor: a line is skipped when its timestamp is **at or before** the app's cursor (the newest timestamp seen), so a line sharing the
  cursor's exact timestamp but arriving in a later fetch is not read; Fly timestamps carry nanoseconds, which makes that rare, and a
  repeating error shows up again anyway. State (cursors, failures, today's opened count) is saved even when filing throws mid-sweep.
- Privacy: **raw log text never goes into a request** (a masking list cannot be complete). The request text, title and tenant are
  built only from structured fields: app, HTTP status, normalised route, `reason`/`code` (only as `^[A-Z][A-Z0-9_]{2,40}$`, else dropped),
  tenant slug (`[A-Za-z0-9_-]{2,40}` with fewer than 8 digits, else empty), counts, first/last timestamps, and exception class
  names (`^[A-Za-z][A-Za-z0-9_.]{2,60}$`, ending in Exception or Error). The request names the app and the time window so a person or AI
  fetches the full text from the Fly logs. A route has its query always dropped; a segment becomes `_id` when it is numeric, hex/uuid,
  16+ characters, holds `@`, 7+ digits, letters mixed with digits (8+ characters), mixed case, 2+ hyphens/underscores, or follows a
  personal collection noun (guests, users, customers, members, profile, reset-password, token); only `[a-z0-9_./-]` survives, 80 characters at most.
  `maskPii` (credentials, `Authorization` and cookie values, DSN passwords, emails, IPv4/IPv6, digit runs of 8+ as `[number]`, ISO dates kept)
  is only a second layer over the title and text. **Residual risk**: a short lowercase word after an unlisted noun (`/api/bookings/an`),
  a one- or two-word route segment that is a name, or an exception class name that embeds personal text can still reach a request.
  A line starting with an error word (error, fail:, [ERR], fatal, Unhandled exception) counts as an error even when Fly tags it info.
  Also: the log `method` counts only when it is an HTTP verb; a line whose timestamp is not ISO is skipped; the `read_failed` incident quotes only the error name and HTTP status (never a response body); a class name must end in Error or Exception and must not look like part of an email.
  Round 5: fingerprints are built only from `[a-z0-9_./-]` with every run of 7+ digits removed; `reason`, `code` and logger values with 7+ digits are dropped; a plain-text reason or code counts only when it is in the built-in list (AGENT_TENANT_UNSUPPORTED, DB_NOT_CONFIGURED) or in `log_sweep_reasons` (JSON reasons need only the UPPER_SNAKE shape). A route segment stays only when it is a word of the built-in API vocabulary (`ROUTE_WORDS` in `logSignals.ts`, lowercase) or `v1`..`v99`, after cutting at `;` and `=`; every other segment is `_id`, so two unknown nouns share one key (add a word to the list to tell them apart). A class name with 4+ consecutive digits is dropped.
  Round 6: HTTP status counts only as an integer in 100..599. Residual risk, accepted as-is because the app wrote them: an UPPER_SNAKE `reason`/`code` from JSON (under 7 digits), a text tenant slug and an exception class name reach the request unchanged; if an app puts personal data in those fields, fix the app.

