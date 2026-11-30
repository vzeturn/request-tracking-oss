# ADR 0007 — Self-checks carry evidence and are sampled; the Worker watches the watcher and writes a morning digest

Date: 2026-11-17 · Status: accepted

## Context

Since ADR 0006 the agent closes a request on its own check. Nothing made that check more than a sentence, and
nobody looked at a closed request again, so one author both did and accepted the work. The watcher that hands
requests to sessions runs on one machine; when it stops, approved requests and answers sit unnoticed. The owner
followed the work by scrolling the Discord channel, one card at a time.

## Decision

- **A verification is evidence.** `deliver` and `confirm_delivery` refuse a `verification` that is shorter than
  30 characters or does not say where the check was done: a web address, a command in backticks, a path, or a
  line "Nơi kiểm tra: …" for a machine or device. The error says what is missing.
- **Random cross-check.** A request closed by the team's own check is drawn with probability 1 in
  `AUDIT_ONE_IN` (default 5, `0` = off) and marked `audit = pending`. The owner is called on Discord, the
  partner is mailed, and both see "Đã kiểm, đạt" (card button, detail page). Not fine is the existing reopen
  with a reason, which records `audit = failed`. The lifecycle keeps its statuses; `audit` is a column.
- **Heartbeat.** The watcher calls the MCP tool `watcher_checkin` every round. A cron trigger (every 5 minutes)
  alerts the owner once when the last check-in is older than 10 minutes and posts once when it returns.
- **Morning digest.** The same cron sends one Discord message per Vietnam day at the first run after 08:00:
  closed yesterday, waiting on the owner, waiting on Acme, in progress, cost logged yesterday and this month.
  The owner is mentioned only when something waits for them. A failed send gives the day back.
- A `settings` key/value table holds the check-in time, the alert flag and the digest day.
- Every requester mail that leaves is logged as `requester_mail_sent` (no address), so delivery can be checked.

## Consequences

- Sessions holding an older tool list still deliver; a thin verification now fails with a message that tells
  them how to write it.
- The alarm also fires when the machine sleeps or is offline on purpose; that is the point of it.
- About a fifth of self-closed requests cost a person one look. The rate is a variable, not a deploy.
