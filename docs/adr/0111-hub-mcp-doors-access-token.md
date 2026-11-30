# ADR 0111: the hub's own MCP doors can require a Cloudflare Access service token

Status: accepted (RT-0781, 2026-11-23). Same pattern as ADR 0099 (the hub calling a project's console) and the dev-library
console (DevLibrary ADR 0008), now for the hub as the server. Part of RT-0592.

## Context
`/mcp` (iMac and agents), `/mcp/cloud` (cloud sessions, per-request pass), `/mcp/inspect` (read-only AI console) and
`/mcp/partner` (a partner organisation's AI agent) answer 401 without a Bearer but are open to the Internet with only that
Bearer: a leaked key alone is enough. The callers are many (cloud sessions on several accounts, routines, iMac watchers,
Acme's agents), so the doors cannot be shut in one step without cutting live sessions.

## Decision
- A Cloudflare Access application with a service-token policy covers the four paths (the Worker's `/login` app is untouched).
  The edge refuses a call without a token and adds `Cf-Access-Jwt-Assertion`.
- The Worker checks that JWT itself (defence in depth, `src/mcpAccess.ts`): RS256 signature against the team's keys, issuer,
  audience `MCP_ACCESS_AUD` (the MCP application, not the login one), expiry, and a `common_name` (a service token; a
  person's JWT has an e-mail instead and does not open an MCP door).
- Per door, two Worker vars (comma lists of `mcp`, `cloud`, `inspect`, `partner`): `MCP_ACCESS_LOG` warns on a call without a
  valid JWT and lets it through (dry run, read with `wrangler tail`); `MCP_ACCESS_ENFORCE` answers 403 `ACCESS_REQUIRED`.
  Enforced with no `MCP_ACCESS_AUD` refuses everything (fail closed). Unset = behaviour unchanged.
- Rollout (owner choice, 2026-11-23: tokens to every caller first, then close the four doors at once): issue service tokens
  (hub-only copy in the kit, one per caller class), teach every client to send `CF-Access-Client-Id/Secret`, put the four doors in
  `MCP_ACCESS_LOG`, confirm no caller is left, then move them to `MCP_ACCESS_ENFORCE`. Rollback is emptying the var.

## Consequences
- A leaked Bearer alone no longer opens a door once enforced.
- Callers that cannot hold a token (an external agent without a secret store) must be given one or stay on a door that is not enforced.
- `/mcp/ops/*`, `/mcp/dispatch` and the signed upload links are out of scope here.

## Amendment (RT-0781, 2026-11-24): the pass carries the caller token
- `issueCloudPass` adds `access: { client_id, client_secret }` to the pass when the `request-tracking` kit holds
  `HUB_MCP_ACCESS_CLIENT_ID` / `HUB_MCP_ACCESS_CLIENT_SECRET` (nothing is added otherwise, so behaviour is unchanged until a
  token is issued). `lead.sh` and `rtgit.py` send it as `CF-Access-Client-Id/Secret` next to the Bearer on `/mcp/cloud`.
- iMac sessions and the watcher send the same headers from their MCP server definition (`headers`), a machine setting.
- Order of the rollout stays: every caller sends the token, then `MCP_ACCESS_LOG`, then `MCP_ACCESS_ENFORCE` (one account first).


## Amendment (RT-0781, 2026-11-25): /mcp/inspect and /mcp/partner enforced, /mcp/cloud last
- Evidence from the Worker log phase (Workers observability, `mcp-access: door <name>` warnings, 24 h): `inspect` and `partner`
  had no call without a service token apart from the probes of this change; the hub reaches its own inspect console in-process
  (`SELF_CONSOLES`) and its partner probe calls `handlePartnerMcp` directly, so neither crosses the gate (the in-process ops relay dispatches to `serveInspect` in `src/index.ts`, Bearer checked, no JWT needed). `/mcp` was enforced
  by RT-1103. Both doors move to `MCP_ACCESS_ENFORCE` (`mcp,inspect,partner`); a Bearer alone now gets 403 `ACCESS_REQUIRED`.
- A partner organisation's agent needs a service token of its own before it can call `/mcp/partner`: issue it in the Access
  app "Request Tracking MCP doors" and hand it over with the partner key. No partner agent called the door in the last 24 h.
- `/mcp/cloud` stays in `MCP_ACCESS_LOG`: sessions that started before the cloud brief carried the headers (PR #654, 25 Nov
  00:25 UTC) still call it with a pass that has no token, and a pass lives at most 4 h. Enforce it once the log phase shows no
  call without a token for a full hour; rollback of any door is removing it from `MCP_ACCESS_ENFORCE`.
- `scripts/ux_audit.py` now sends `HUB_MCP_ACCESS_CLIENT_ID/SECRET` (read from the kit) to `/mcp/inspect`.

## Amendment (RT-0781, 2026-11-25): /mcp/cloud enforced, all four doors closed
- Evidence (Workers observability, `mcp-access: door cloud` warnings): the last call without a service token was at 01:09 UTC;
  by 05:40 UTC there had been none for 4.5 h, longer than the 4 h life of a pass, so no session holding a pass issued before the
  cloud brief carried the headers (PR #654) can still be live. This session's own `/mcp/cloud` calls carry the token and raised no warning.
- `MCP_ACCESS_ENFORCE` is now `mcp,cloud,inspect,partner` and `MCP_ACCESS_LOG` is empty. A Bearer or pass alone gets 403 `ACCESS_REQUIRED` on every door.
- Rollback: remove `cloud` from `MCP_ACCESS_ENFORCE` and put it in `MCP_ACCESS_LOG` (one deploy). A session that starts
  without the token in its brief cannot reach the hub; the brief and `lead.sh` always add it when the kit holds `HUB_MCP_ACCESS_*`.
