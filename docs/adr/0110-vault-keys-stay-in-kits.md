# ADR 0110: dl-vault keys stay in the project kits (accepted risk)

Date: 2026-11-22 · Status: accepted · Request: RT-0714 · Relates to: ADR 0006, 0109

## Context
The review of RT-0584 found two placements that go past the AppRole boundary of ADR 0006:
- `FLY_API_TOKEN_DL_VAULT` sits in the dev-library kit; with it a cloud session can `fly ssh` into the unsealed Vault machine
  as root (High).
- `VAULT_HUB_ADMIN_*` (near-root AppRole of the hub) sits in the request-tracking kit, which is mirrored to
  `kv/projects/request-tracking/kit`, so `hub-ai` (read-only) can read the admin credential (Medium).
The proposal was to move both to `kv/admin/*` or a Worker secret and give routine checks a read-only Fly token.

## Decision
The owner (2026-11-22) chose to keep the current placement and record the risk. Nothing moves.
- It follows the standing rule that cloud sessions hold every key the iMac holds (ADR "cloud gets every key", RT-0451) and
  the hub's own authority to cut keys and rotate secret ids (RT-0653, RT-0668).
- The two keys stay out of every copy the hub itself makes into other kits (`^VAULT_` in `capabilityAutoSupply.ts`,
  `VAULT_*` refusal in the watcher supplier, RT-0668).

## Consequences
- A compromised cloud session or `hub-ai` could reach Vault with root-level rights. Accepted for now; the weekly owner
  mode (ADR 0109) widens the same trust until 2026-11-29.
- Mitigations kept: no secret in logs or output, rotation of the secret ids (RT-0668), unseal key held off-Vault by the
  owner, Vault sealed state watched by the hub.
- Revisit when owner mode ends or when a read-only Fly token for routine checks is cheap to add (option A of the request).
