# ADR 0065: A machine lease on a due scheduled request cannot outlive its holder's silence

Date: 2026-11-20 · Status: accepted · Request: RT-0392

## Context
RT-0310 was parked as scheduled and fell due at 11:29Z. It sat untaken for six hours: the iMac watcher held it
(`claimed_by='imac'`, `claim_until` 18:42Z) and nobody worked it. The watcher's `renew()` re-claims every request the
machine holds once less than 60 of its 120 lease minutes are left, every round, whether or not anyone works it, and
`claimWork` accepted a renewal unconditionally (lease 10 minutes to 24 hours). So the lease never ended while the iMac was
on. The cloud's `candidates()` and `claim()` only take a request with no claim, an expired one, or a parked cloud one, so a
live machine lease blocked the cloud forever. `reportOverdue` excluded requests with a live machine lease, so not even a
`due_not_taken` line was written.

## Decision
- **Stale due lease.** A request is one when: `in_progress`, `waiting_on='scheduled'`, due (`waiting_until <= now`),
  note not `[cần iMac]`, held by a machine (not '', `cloud` or the ops agent) under a live lease, and the holder is
  silent: `now - max(waiting_until, updated_at, claimed_at) > DUE_IDLE_MS` (20 minutes). A session write bumps
  `updated_at`; a fresh claim sets the new column `claimed_at` (migration 0062). A renewal does not move `claimed_at`.
- **Cap on renewal.** `claimWork` refuses to renew a stale due lease, releases it and logs `due_lease_revoked`
  (`renewal_refused_idle`). A lease on a due scheduled request cannot be renewed without progress beyond 20 minutes past due.
- **Cron revoke.** `reclaimDueLeases` runs first in `fireStandby` (every 5 minutes, even with the fire URL unset) and
  releases every stale due lease with an UPDATE guarded on the exact lease, so the request is a normal candidate in the same
  round: taken within one 5-minute cycle of going stale. Every decision is logged (`due_lease_revoked` / `due_lease_kept`
  with `holder_idle`, `needs_imac` or `holder_active`).
- **`[cần iMac]` is exempt**: those are the iMac's to do and the cloud cannot take them.
- **Visibility.** `reportOverdue` no longer hides machine-held requests; each `due_not_taken` line carries
  `reason`: `held_by_machine`, `held_by_cloud` or `unclaimed`.
- The watcher on the iMac is unchanged.

## Consequences
- A due request is at most about 20 minutes plus one cron round away from a taker, whoever held it.
- A machine that really works a due request keeps it by touching it (any write) or by claiming it again after it was released.
- A renewal of a due lease that is not yet stale, and a machine retaking its own lapsed lease, move `claimed_at`:
  the watcher hands a due request to a session through `claim_work`, so that session gets 20 minutes to make its
  first write. The cap holds because each renewal buys at most 20 minutes of silence. A session that works longer
  than that without any write loses the lease and the cloud may take the request too.
- Batch idle detection, `keepCloudClaim`, `BUSY` and `PARKED` are untouched.
- A watcher keeps trying to renew; it gets `claimed=false` once and the request goes to the cloud.

## Ghi chú sửa đổi
- 2026-11-22 (RT-0735): cloud holds got their own release step, `releaseOrphanCloudHolds` (`src/services/dueLeases.ts`),
  run right after `reclaimDueLeases` in every round. It clears the `cloud` mark on a scheduled request whose claim ran out,
  that nobody called on for 10 minutes after it fell due, or that its session parked on its own schedule; a session that
  called after the request fell due keeps it. `setWaiting` releases the mark when a request is parked on a schedule (the
  dispatcher's own "working" park keeps it), `keepCloudClaim` stamps `claim_renewed_at` and takes the mark back on a call
  once the request is due or resumed (never for iMac work), and `PARKED` also matches an unclaimed due schedule. The
  machine-lease rules above are unchanged; the last line of Consequences ("`keepCloudClaim`, `BUSY` and `PARKED` are
  untouched") held until this change.
