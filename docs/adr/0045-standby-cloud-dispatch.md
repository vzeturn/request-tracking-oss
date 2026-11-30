# ADR 0045: Standby cloud dispatch while the iMac is off

Date: 2026-11-20 · Status: accepted · Request: RT-0253

## Context

The watcher on the owner's iMac is what hands approved requests to sessions, cloud sessions included (ADR 0043/0044).
When the iMac is off or offline nothing moves, although most work can run in Claude cloud sessions. The owner asked
that dispatch move to the hub or the cloud while the iMac is away (2026-11-19).

## Decision

- A Claude routine (claude.ai, hourly, all project repositories as sources) asks `POST /mcp/dispatch` with its bearer
  `CLOUD_DISPATCH_TOKEN` (Worker secret; unset = off) for the next request.
- The hub answers `idle` while any watcher machine checked in within `STANDBY_SILENT_MS` (6 min, three missed 2-minute
  check-ins), so the iMac stays first.
- Otherwise it picks, by priority, an approved request (not held for the ops agent), a scheduled one that is due
  (not parked with `[cần iMac]`) or work under way nobody continues, in an active project with `projects.github`, not
  claimed and without a cloud pass used in the last 30 min. It claims it as `cloud` for 2 h, starts it, parks it as
  scheduled +2 h, issues a cloud pass and returns the same brief the watcher's cloud lane writes.
- Every call through the pass extends the `cloud` claim to 30 min past that call, so a returning iMac (`claim_work`)
  leaves the request alone while the cloud session works; a silent session's request becomes free again.
- Work only the iMac can do is parked by the session as scheduled with a note starting `[cần iMac]`; the hub does not
  hand it out again, the watcher resumes it when the iMac is back.

## Consequences

- The iMac being off delays only iMac-bound work (SQL Server, ops MCP channels, signing keys, devices).
- Near-instant wake (amendment 2026-11-20): the hub cron (every 5 min) calls the routine's API trigger
  (`ROUTINE_FIRE_URL`, secret `ROUTINE_FIRE_TOKEN`, beta `experimental-cc-routine-2026-04-01`) when the machines are
  silent and a request waits, at most once per 10 min. Work is picked up about 6-11 min after the iMac goes off, or
  within 5 min of approval while it is off. The hourly schedule stays as fallback; without the token only it runs.
  A failed wake throws, so `scheduled_failed` shows it in the Worker logs.
- One session per project (amendment 2026-11-20, owner): the routine session keeps asking `/mcp/dispatch` with
  `{"project_id": <its project>}` until that project is idle, so related requests share one session and one checkout.
  A call without `project_id` skips every project with a cloud pass used in the last 30 min, so parallel sessions work
  different projects; the wake fires only for a project with no session.

## Amendment 2026-11-20: cloud-first (RT-0281)

The owner wants the cloud to work first even while the iMac is online; the iMac only does what needs the physical
machine. The watcher-silence gate is gone from `dispatchNext` and `fireStandby`. Each 5-minute cron round wakes the
routine once per project that has waiting work and no live cloud session, at most 3 a round and 6 live sessions in all.
`claim_work` refuses a machine (reason "cloud làm trước…") any approved or in-progress request of an active project with
a GitHub repo, unless the cloud parked it with a "[cần iMac]" note or nobody touched it for 2 hours (the fallback when
the cloud is down or full). Delivered-request checks stay with the machines. The gate applies only while
`CLOUD_DISPATCH_TOKEN` is set, so an installation without cloud dispatch behaves as before.
