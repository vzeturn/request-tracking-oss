# 0132. iMac only for physical work; every request carries its cloud preparation (RT-1072)

- Extended by ADR 0147 (RT-1301): work that must use Fable is also given to the iMac while it is online (`imac_pref = 5`).

Status: accepted (owner, 2026-11-24)

## Context
Several hub sources marked a request `requires_imac` without a physical reason, so the cloud (which holds the same
authority since RT-0451) could not take it: the RT-1056 preference for upgrade work of chosen projects, the RT-1062
content rule (any note containing "iMac") and loop rule (cloud released twice), a need no source has
(`capabilityNeeds`, ADR 0121), and an owner-mode answer to an access wait that mentioned an iMac step.

## Decision
- `requires_imac` means a real machine: macOS/Xcode/iOS simulator, hotel devices or LAN the hub cannot reach, a sign-in
  bound to the owner's device. `needsPhysicalMachine` (cloudPrep.ts) is the one test.
- Removed sources: RT-1056 preference marks, the RT-1062 loop rule, `provisionYourself` marking, owner-mode `imac` for
  non-physical steps. The RT-1062 content rule stays but also needs physical wording.
- Review on every sync (cron and dispatch): `releaseNonPhysicalMarks` takes the mark off open requests whose text names
  no physical work and logs `imac_mark_removed` with the reason. Kept: marks an owner set by hand, grants
  (`origin = ai_grant`, decided by their own physical flag) and a request the iMac holds right now.
- An AI session (`set_requires_imac`, `create_request requires_imac`) is refused for non-physical work; it uses
  `request_capability`, `request_imac_access` or `request_upgrade` instead.
- Each request has a "Chuẩn bị cho cloud" part (repo, install command, keys, permissions, data, tools), derived from the
  request text and the project (`deriveCloudPrep`), shown as `cloud_prep` in get_request (team only) and appended to the
  cloud brief. Before a session is handed the request the hub supplies keys the kit lacks from the other kits
  (`prepareForCloud` → `supplyFromKits`, Fly tokens minted); what it cannot supply is listed for `request_capability`.

## Consequences
Remaining non-physical exception: a grant that would nest another grant is handed to the iMac (imacAccess.handToImac),
because the cloud may not widen its own access with the hub-admin root key. Tuning fields `imac_prefer_*` and
`imac_loop_releases` are now unused and kept only so stored settings still parse.
