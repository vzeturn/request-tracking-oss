# ADR 0006 — The agent checks its own delivery, says when it waits, and the partner is always told

Date: 2026-11-17 · Status: accepted

## Context

Every delivery waited for the partner to accept it, even when the agent could open the running product and
check the result itself: twelve requests sat in "Chờ nghiệm thu". Requests stayed "Đang xử lý" while nobody
worked on them, with no way to show that the work was blocked on someone. All requests so far were recorded
by the owner through AI sessions, so the requester mail introduced in ADR 0004 never reached Acme.

## Decision

- **Self-check closes a request.** `deliver` takes `verification` (what the agent checked on the running
  product and what it saw) and `partner_check` (only what Acme alone can check: their devices, accounts,
  real data, taste). With a verification and no partner check the request goes straight to `accepted`;
  with a partner check it stays `delivered` and says what is asked of them. A delivery without either
  behaves as before, so sessions holding an older tool list keep working. `confirm_delivery` records the
  check for a request delivered earlier.
- **Waiting is a visible state, not a new status.** `set_waiting` marks an `in_progress` request as waiting
  on the owner, the partner or a third party, with a note. The lifecycle and its rules are unchanged; the
  list, the detail page, the mail and the Discord card show "Chờ …" instead of "Đang làm". Any workflow
  action clears it. A waiting request is not nudged; when it carries a resume time (`resume_at`), the watcher
  asks the session to continue once that time has come (added in 1.4.1).
- **The partner is mailed about every request of their organisation.** When the requester is not a user
  (owner-recorded requests), the active partner users of the project's organisation receive the mail as
  followers: receipt, decisions, questions, waiting on them, delivery, completion. Routine progress is not
  sent to followers. A mail that needs their action carries a "CẦN BẠN XỬ LÝ" box.
- **The watcher keeps work moving.** Besides approved requests it hands off `in_progress` requests untouched
  for 45 minutes with no waiting state (continue, or declare what it waits on) and deliveries with no check
  after 15 minutes (check, then `confirm_delivery`). A busy session is not interrupted; three unanswered
  nudges an hour apart end in an internal comment for the owner.
- **Request list.** Eight slim KPI tiles in two rows replace the four tiles and the open/closed switch; each
  is a filter and together they add up to "Tất cả". Each project has its own hue (tag and row stripe);
  status pills use short labels and one colour per status.

## Consequences

- "Hoàn tất" now means checked by the agent or accepted by the partner; the detail page says which, with
  the verification text. The partner can still reopen a closed request.
- The quality of a self-check rests on the session doing it honestly; the verification text is the audit
  trail and is shown to the partner.
- Nudges wake project sessions (subscription usage). Thresholds: `RT_WATCH_STALE_AFTER`,
  `RT_WATCH_CHECK_AFTER`, `RT_WATCH_NUDGE_RETRY_AFTER`.
- Since 1.4.2 the watcher stops sessions of registered projects idle for 10 minutes (3 minutes since 1.29.1; owner: a session that
  finished or waits should not keep running). "Idle" is the session's own status plus no transcript write
  for that long; a session waiting for a person's answer counts as idle too and is resumed by hand.
