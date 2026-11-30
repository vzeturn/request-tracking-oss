# ADR 0124: Verifier registry per partner_check group

- Status: accepted (2026-11-24, RT-1050 slice A). Slices B (classification) and C (deliver gate) are separate.

## Context

Work that ends in a partner_check falls into eight groups: 1 peripherals, 2 mobile app on a real device, 3 email to
inbox, 4 on-prem Windows install, 5 reconcile vs legacy SEA, 6 UI/design review, 7 third-party gateway (VNPT/MISA),
8 MFA/Access login. Today a person checks each; automated verifiers can replace many, but the hub has no list of them.

## Decision

- Table `verifiers` (migration 0113), unique on (partner_group, name): project_id, invocation `mcp` | `http` |
  `dl-agent`, target, evidence_kinds (comma list of `image` | `log` | `metric` | `hash`).
- Service `src/services/verifiers.ts`; MCP tools `list_verifiers` (team), `upsert_verifier` and `delete_verifier`
  (owner or agent actor, like `set_upgrade_policy`; a cloud pass may call `upsert_verifier` (RT-1118) but not `delete_verifier`).
- Validation: group 1-8, name pattern, project must exist, http target must be an https URL, at least one known
  evidence kind. Unknown verifier on delete is 404.
- This slice is a registry only: it does not classify requests and does not gate delivery.
