# ADR 0079: Blocker lane — work that others are parked on goes first, has a deadline and calls the owner

Date: 2026-11-21 · Status: accepted · Request: RT-0555

## Context
A request missing a permission, a tool or a capability parks itself on another request (`waiting_on = 'hub'`,
`waiting_blocked_by`, filed by `request_imac_access`, `request_capability` or `set_waiting hub`). The blocker then queued
by its own priority: a `normal` grant holding up an `urgent` customer request waited behind fresh work, the capacity gate
could defer it, nobody was called when it sat in `needs_info` or waited on the owner, and a fix that did not hold
(RT-0540 delivered flyctl, RT-0548 hit the same gap a few hours later) was filed as a new, ordinary request.

## Decision
`src/services/blockerLane.ts`, cron job `blocker_lane` (every 5 minutes, before `replan`) and right after a request parks:
- **Priority inheritance**: an open blocker takes the highest priority of everything it holds up, transitively (depth 5,
  cycle-safe), never below `high`. The raise is an event `priority_raised` with the chain; the dispatcher and the
  planner already order by priority.
- **Emergency rank on the watcher**: a request another `in_progress` request is parked on (`blocks_others`) ranks 0 in
  `capacity.rank_of`, so the capacity room and load gates never defer it (only the weekly and emergency ceilings do).
- **Deadline and call**: the owner is called (`notify` level action, `callOwner`) once per 6 hours per blocker when it
  waits on a person (`needs_info`, `submitted`, `waiting_on owner/partner`) or when work has been parked on it for over
  2 hours and no session holds it. The call lists what it blocks. Event `blocker_alert`.
- **Re-block = fix not thorough**: a request resumed by blocker A (its `answered` event) that parks on another blocker B
  within 24 hours marks A and B with `reblocked`, makes B `urgent` and tells the session to fix the root cause.

## Consequences
- Grants and capability work jump the queue as soon as they hold up anything; nothing they block can sit silently.
- The lane only raises; it never lowers a priority, so a raise stays after the blocked work resumes (the blocker is
  normally delivered by then).
- File-scope yields (`workScopes`) also park on a sibling; the sibling is raised but not alerted while a session holds it.
