# 0140 — Session failures, needs manifest and preflight (RT-1165)

Status: accepted (slices A, B, C, E, F); D is done for GitHub, Sentry and AWS (kinds `github_token`, `sentry_token`, `aws_key`).

## Context
Routine sessions failed on keys and permissions and the hub could only see "the session never called back". Since
2026-11-25 every door (/mcp, inspect/partner, cloud) needs the Access service token, so a session with an old prompt gets
403 ACCESS_REQUIRED without a trace.

## Decision
- B: `/mcp/dispatch` takes `{mode:"session_failure", kind, subject, door, request_code, detail}` (kind: key_missing,
  key_expired, access_denied, auto_mode_block, tool_forbidden; subject is a NAME, never a value) and
  `{mode:"preflight", ok, missing}`. Stored in `session_failures` / `session_preflights` (migration 0128);
  `routine_metrics.session_failures` shows them per account and day, the most named keys/tools and the preflight pass rate.
- C: the fire text carries a hub-built "Needs of this request" line (keys incl. GH_TOKEN, keys missing in the kit, doors with
  the Access token, tools, repo) from `needsManifest.ts` (request text + project kit).
- A: lead.sh `preflight` checks the MCP door with the Access headers, GH_TOKEN (present, accepted by GitHub) and the keys the
  brief names against the pass's secret names; each miss is reported and printed as a PREFLIGHT line, and the NEXT line tells
  the session to supply it (request_capability / mint with set_cloud_kit) and carry on.
- F: `session_failure_threshold` (setting, default 5) or more failures of one kind on one account in an hour (counted per request and 10-minute bucket; a request-only key_missing never counts) pause that
  account for an hour (account_mode `paused`, by `hub:session-failures`, logged in account_mode_log); never overrides a mode the
  owner already set.

## Not in this slice
D: AWS keys are probed as a pair (`AWS_ACCESS_KEY_ID<suffix>` + `AWS_SECRET_ACCESS_KEY<suffix>`) with a SigV4 STS GetCallerIdentity call: 200 ok, 403 InvalidClientTokenId/SignatureDoesNotMatch/ExpiredToken revoked, anything else unknown; renewal stays `capability`. (kitProbes.ts also covers Fly, Cloudflare, Vault, GitHub `/user` incl. the token-expiration header, Sentry `/organizations/`; 401 = revoked, anything unreadable = unknown).
E (done): `account_canary` (ops tool; migration 0130 `account_canaries`) with action `start` wakes one probe session per account
with fire text `RT_CANARY=<run id>`; lead.sh `canary_check` tests the dispatch door and the cloud door (`/mcp/cloud` with the Access service token the hub hands over via `canary_access` and a bogus bearer: 401 = through Access, 403 = Access refused; GH_TOKEN is covered by the per-request preflight), posts `{mode:"canary"}`
(names only) and ends without taking work. `status` / routine_metrics `canary` give the verdict per account; `enforce_allowed` is true
only when every wakeable account passed within 6 hours (no answer in 45 min = failed). Run `start` after every door/key change and make
a door mandatory only when `enforce_allowed` is true. The hub does not flip the Cloudflare Access policy itself.

A canary ignores the pause/reserve/usage gates: an account over its limit shows `fire_failed` and blocks enforce until the limit resets. An account without a dispatch token is not woken (`fire_failed`).
