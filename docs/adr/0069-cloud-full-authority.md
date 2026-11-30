# ADR 0069: A cloud session has the iMac's full authority

Date: 2026-11-21 · Status: accepted · Request: RT-0451 · Amends: ADR 0067, RT-0416, RT-0443

## Context
Many requests stopped only because a cloud pass was narrower than the iMac: it could change only its own request and
project, pull no other project's kit, supply no capability, and every permission gap became an iMac-only request. The
owner wants the cloud to have the same full authority as the iMac.

## Decision
- The cloud MCP (`/mcp/cloud`) opens every tool of the iMac's MCP, for any request and any project. Closed stay only the
  watcher's lane mechanics (`cloud_pass`, `watcher_checkin`, `claim_work`) and `log_work` (sessions never log labor).
- `cloud_secrets` takes an optional `project_id` to read any project's kit; `agent:cloud` may pull kits and supply
  capabilities like `agent:imac` (`TRUSTED_AGENTS`). Every kit read stays in `cloud_kit_log`; every attachment read is
  logged on the attachment's own request.
- `request_imac_access` files an approved grant that the iMac or a cloud session takes. Only `physical=true` sets
  "Bắt buộc iMac xử lý". Grants raised by the ops agent and the acceptance check follow the same rule.
- The hub ops agent still never takes a grant request (`origin = 'ai_grant'`): it does no account administration (ADR 0039).

## Consequences
- Cloud sessions settle permission and key gaps without the iMac, and finish cross-project work themselves.
- A leaked pass is worth as much as the iMac's key until it expires (4 h) or is revoked; passes stay per session, short
  and revocable, and are never printed or committed.
