# ADR 0082: "Gỡ chặn" flag on requests

Status: accepted (RT-0561, 2026-11-21). Extends ADR 0079 (blocker lane).

## Context
The blocker lane (ADR 0079) raises a blocker's priority to the highest of what it holds up, but a raised blocker still
queues beside every other urgent request, and the owner had no way to say "this one unblocks others, do it now".

## Decision
- `requests.unblocker` (migration 0081). The owner ticks or clears "Gỡ chặn" on the request page
  (`PATCH /api/requests/:id/unblocker`) or through MCP `set_unblocker`; AI sessions may too.
- The hub marks it by itself (`unblocker_marked` event): every permission/tool grant the AI files (`requestImacAccess`,
  `raiseGap`, also when an open duplicate absorbs the grant) and every open request another one is parked on (the
  blocker lane sweep). A mark the owner cleared (`content_edited` `unblocker:off`) is never re-applied.
- Dispatch order: the cloud dispatcher sorts `unblocker DESC` before priority and lets an unblocker past the
  per-project session cap; the iMac watcher ranks it 0 (emergency), so the capacity gate never defers it.
- Account and plan limits still apply: an unblocker goes first in the queue, it does not create capacity.

## Consequences
A grant blocking urgent work is taken in the next dispatch round even when its own priority is low. The migration
backfills open grants and current blockers.
