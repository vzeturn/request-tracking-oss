# 0015 — A delivery nobody answers is accepted after three quiet days

Status: Accepted (2026-11-18).

## Context
Delivered requests wait for the partner to accept them. When nobody does, they stay "waiting for acceptance"
for ever: the list grows, the "Chờ Acme" count stops meaning anything, and finished work never shows as done.

## Decision
- A request in `delivered` is accepted by the system 3 days (`AUTO_ACCEPT_DAYS`) after the delivery or the last
  non-internal message in its conversation, whichever is later. Any reply restarts the clock.
- 24 hours before (`AUTO_ACCEPT_NOTICE_HOURS`) the requester is reminded by e-mail and Discord with the exact time.
  A request is never closed without that reminder: one already overdue is reminded first and closes no sooner than
  24 hours later. A reply after the reminder needs a new reminder.
- A delivery the team is holding itself (`waiting_on = 'owner'`) is skipped.
- The acceptance is an ordinary `accept` by the actor "Hệ thống (tự nghiệm thu)" with a note saying why, so history,
  mail and Discord show it, and the partner can still reopen the request ("Mở lại để bổ sung").
- The request page shows when the request will close on its own. `AUTO_ACCEPT_OFF=1` turns the rule off.
- Runs in the 5-minute cron job.

## Consequences
Lists reflect what is really open. A partner who is away for more than three days finds the work accepted, and
reopens it if something is wrong; the reminder makes that rare.
