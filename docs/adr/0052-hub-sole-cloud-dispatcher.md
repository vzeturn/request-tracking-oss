# ADR 0052 — The hub is the only cloud dispatcher; the iMac is one machine of the fleet

Date: 2026-11-20 · Status: accepted (RT-0309)

## Context

Two paths sent work to Claude cloud sessions:

1. the hub cron (`fireStandby`, every 5 minutes) wakes the standby Routine, which takes a project through
   `/mcp/dispatch` (RT-0253 standby, cloud-first since RT-0281);
2. the iMac watcher's pilot lane (`cloud_lane.launch` = `claude --cloud`, switched on by `cloud-lane.json`).

The second path only worked while the iMac was on, ran beside the hub's limits instead of under them, and made the
iMac a single point of failure for hand-off.

## Decision

- **Cloud work is dispatched by the hub alone.** The cron chooses projects by priority, wakes at most
  `FIRES_PER_ROUND` (3; 6 since 2026-11-21) sessions a round and `MAX_CLOUD_SESSIONS` (6; 12 since 2026-11-21) at once, whether or not any machine is online.
  Since 2026-11-21 the hub can wake a second routine on the owner's second Claude account; both caps are then per
  account and wakes alternate (docs/SECOND_CLAUDE_ACCOUNT.md).
  The weekly AI budget (ADR 0035) and the pass rules (ADR 0044/0045) apply unchanged.
- **The watcher no longer launches cloud sessions.** `cloud_candidate`/`start_cloud` are removed from
  `agent/rt_watcher.py`; `cloud-lane.json` is retired. `poll_cloud` stays so a run launched before this change is
  still followed to its end.
- **A machine (the iMac included) claims only:** requests whose waiting note starts with `[cần iMac]`, requests of a
  project without a GitHub repository, and requests the cloud left untouched for `CLOUD_GRACE_MS` (2 h) — the
  `cloudFirst` gate in `claimWork`. A cloud session hands work back by `set_waiting` with a `[cần iMac] …` note.

## Consequences

- The iMac can be off without stopping the queue; only `[cần iMac]` work (see `docs/CLOUD_IMAC_ONLY.md`) waits for it.
- One place to tune concurrency and order: `src/services/cloudDispatch.ts`.
- `cloud_lane.py` keeps `rank`, `poll` and the brief text; its launch helpers are unused by the watcher and go when
  no old run is left.
