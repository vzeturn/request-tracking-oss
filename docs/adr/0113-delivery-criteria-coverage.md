# ADR 0113: Verification must cover every acceptance criterion; one reminder per wait

Date: 2026-11-23 · Status: accepted · Request: RT-0862

## Context
Deliveries came back because the verification checked part of the request only, and requests sat for days waiting on a
requester who had forgotten the question. The owner asked the hub to refuse deliveries that skip a criterion, to remind
silent requesters once, and to show the waits on the Today page.

## Decision
- **Coverage rule** (`src/services/criteriaCoverage.ts`, applied in `selfCheck` for deliver and confirm_delivery):
  - Criteria are the non-empty lines of `acceptance_criteria` (bullets stripped; a leading "1." / "(1)" / "TC1" is kept as
    the criterion's number, otherwise its position).
  - Evidence lines are the lines of `verification` plus `partner_check` (what only the partner can check still counts).
  - A line naming a criterion's number covers it. Otherwise a line covers it when it shares at least min(2, n) of the
    criterion's words and at least 40 % of them (lower case, diacritics folded, words of 3+ letters, stop-words removed).
    Each line covers at most one criterion by keywords, so one long line cannot stand for all of them.
  - Refused (400 INVALID, the MCP error names the uncovered criteria) when any criterion is uncovered or there are fewer
    evidence lines than criteria. Skipped when `acceptance_criteria` is empty, and when no verification is given (the
    existing evidence rules decide that case).
- **Wait reminders** (`src/services/waitReminder.ts`, cron job `wait_reminders`): needs_info, or in_progress with
  waiting_on `partner`, for more than 24 h gets one public comment by an agent-kind system actor plus a milestone
  notification. The episode starts at the last `action:request_info` (needs_info) or `waiting` event; a `wait_reminder`
  event at or after that start means it was reminded. Not pausable: a reminder costs no AI.
- **Hub waits through merges**: merging a blocker moves the waiters' `waiting_blocked_by` to the keeper, so the existing
  resume-on-blocker-done paths keep working.
- **Today tiles** reuse `computeWeek` over a rolling 7-day window (`recentFlow`), plus the hours spent in needs_info,
  so no metric query is duplicated.

## Consequences
Sessions must write one line per criterion, which the delivery-verification skill already asks for. Keyword matching can
miss a paraphrase; the refusal text tells the session to number its lines, which always matches.
