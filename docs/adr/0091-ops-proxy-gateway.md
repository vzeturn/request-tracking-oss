# ADR 0091: sessions reach project ops channels through a hub relay

Status: accepted (RT-0594, 2026-11-21). Slice 2 of RT-0592. Builds on ADR 0044 (cloud pass), ADR 0078 (a pass reaches
only its own project) and the ops channel handover (ADR 0027).

## Context
Each project hands the hub an ops channel: an MCP URL, a token and a tool policy (`read_tools`, `write_tools`,
`blocked_tools`). The hub's own ops agent uses it, but iMac and cloud sessions call a project's console directly with
the project's own MCP key, taken from the project kit. Two problems follow:
- every session holds a long-lived console key;
- the hub sees none of these calls.

RT-0592 wants project channels reachable only from Workers (service bindings, Workers VPC, Access mTLS). Without a
relay, that change would cut sessions off from their tools.

## Decision
- **Door.** `/mcp/ops/:project` on the hub is a Streamable HTTP MCP endpoint that relays to that project's ops channel
  (`src/mcp/opsProxy.ts`).
- **Who may call.**
  - A cloud pass, for its own request's project only, and only while that request is approved or in progress: a
    delivered or closed request's pass (still valid for up to 4 h) gets 403. Any other project gets 403 too. Both are
    checked before the body is read and are logged. The emergency stop
    answers 423, as on `/mcp/cloud`.
  - The iMac/owner key `RT_MCP_TOKEN`, for any project. The optional `x-rt-request` header links the call to a request.
  - Anything else gets 401.
- **Policy.**
  - `tools/list` offers only `read_tools` ∪ `write_tools` minus `blocked_tools`. Each description is prefixed `[đọc]`
    or `[ghi]`.
  - `tools/call` refuses blocked and unlisted tools without calling upstream (fail closed), and refuses arguments over
    64 KB. A body is capped at 256 KB and a batch at 20 messages.
  - Upstream text is redacted with the project's kit values before it is returned.
- **Transport.**
  - When the Worker has a service binding named `OPS_<PROJECT_ID>`, the call goes through it.
  - Otherwise it goes over HTTPS to the channel URL with the stored channel token, which never leaves the hub.
  - Workers VPC and Access mTLS plug into the same `transportFor` seam later, project by project.
- **Log.**
  - Every authenticated `tools/list` and `tools/call` writes a row in `ops_proxy_calls` (migration 0087). So does every
    refusal: blocked, not allowed, too large, forbidden, paused, bad request (including a body that is not JSON), no channel,
    kit unavailable. A non-POST (405) and an unknown JSON-RPC method are not logged. A row holds
    project, request, actor, method, tool, outcome, duration and a sha256 of the arguments. The arguments themselves are
    never stored. `initialize`, `ping` and notifications are not logged.
  - Nothing goes on the request timeline. A partner reads that timeline, and these are internal operations. The
    owner reads `ops_proxy_calls` instead.
  - Unauthenticated attempts are only logged to the console.

## Consequences
- A session needs no project MCP key: its pass or the iMac key is enough. Project keys can leave the kits once every
  project's channel is reached through the relay, and each channel can then move to Worker-only access without breaking
  sessions.
- Each call costs three upstream round trips (initialize, initialized, call) and one D1 write. Calls are a few hundred a day at most,
  well inside the Workers and D1 free allowance, so there is no new infrastructure cost.
- The hub becomes a point of failure for console access. If the hub is down, the iMac can still use the project key
  directly until the kits drop it.
- The policy is only as good as each project's handover lists. An unlisted tool is unusable through the relay until the
  project lists it.

## Revision notes
- 2026-11-21 (RT-0594, after the first deploy): a channel on the hub's own host (request-tracking's `/mcp/inspect`) got
  HTTP 522, because a Worker cannot fetch its own hostname. Such a call is now dispatched in-process (`selfAware`), but
  only for `/mcp/inspect`; any other path on the hub's host is refused, so the relay cannot recurse into itself.
