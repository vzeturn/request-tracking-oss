# ADR 0085: partner agent gateway (`/mcp/partner`)

Status: accepted (RT-0523, 2026-11-21). Builds on ADR 0016 (organisations as data) and ADR 0044 (cloud pass door).

## Context
A partner organisation (first Acme) runs its own AI agent and wants it to file requests, follow them, read results and
answer the team's questions without a person typing on the web. The hub's MCP doors so far serve only SR's own agents
(`/mcp` for the iMac, `/mcp/cloud` for a cloud pass); none of them is safe to hand to an outside organisation.

## Decision
- A new door `/mcp/partner` (`src/mcp/partner.ts`), JSON-RPC 2.0 over HTTP POST, same stateless shape as `/mcp/cloud`.
- The bearer is a partner agent key bound to ONE organisation (`src/services/partnerKeys.ts`, table `partner_agent_keys`,
  migration 0082): `pak_<8-char id>_<64 hex>` (32 random bytes). Only its SHA-256 is stored and looked up; the key is shown
  once at mint, can expire (`expires_days`) and be revoked. Missing, unknown, revoked or expired keys get the same bare
  `401 {"error":{"code":-32001,"message":"Unauthorized"}}`; refusals of a known key are audited.
- Every call runs as a partner Actor of that organisation (`kind 'partner'`, `org`, `source 'mcp'`,
  `id partner-agent:<keyId>`, `name Agent <org name>`). No new filtering: the services' existing org scoping
  (`scopedOrg`) and the workflow RULES decide what it sees and may do, exactly as for a partner person.
- Whitelist (`src/mcp/partnerTools.ts`): `list_projects`, `create_request`, `list_requests`, `get_request`, `add_comment`,
  `answer_question` (answerOption, or `resubmit` of a needs_info round, or a comment when an in-progress request waits on
  the partner) and `confirm_delivery` (the `accept` action, which RULES already give a partner). Nothing else is callable;
  in particular no approval, delivery, cancellation or reopening, and no owner tool.
- Rate limits per key, fixed windows in D1 (`partner_agent_rate`), each counted by one `UPSERT ... RETURNING`: calls per
  hour (default 120), calls per day (1000), new requests per day (30), configurable at mint. Over a limit: JSON-RPC error
  `-32029` with `data.retry_after` and, for a single message, HTTP 429 with `Retry-After`.
- Audit (`partner_agent_audit`): one row per call through a known key (ok, tool error code, `UNKNOWN_TOOL`,
  `RATE_LIMITED`, `AUTH_REVOKED`, `AUTH_EXPIRED`) with key id, org, tool, request id, short error, time; never the key
  nor the call's free text.
- Key management stays with the owner: MCP tools `partner_agent_key_create`, `partner_agent_key_list`,
  `partner_agent_key_revoke`, `partner_agent_audit` on the owner/agent tool list. Minting and revoking are the owner's or
  the iMac's only (same gate as kit keys, RT-0479); listing and the audit are open to staff. No org-admin web UI yet.

## Consequences
A partner's agent works with the same rights as a partner person and no more; partner text stays data handled by the
same services (no AI is called by this door). A leaked key exposes one organisation's requests until revoked, bounded by
its limits; the audit shows what it did. The hub's own agents keep their doors unchanged.
