# ADR 0126: Measure partner_check by group and remind with a one-tap option (RT-1048, M4 slice)

- Status: accepted (2026-11-24). Part of stage 4; auto-closing a check with a verifier run is a later slice.

## Context
ADR 0124 listed eight partner_check groups and a verifier registry, but nobody measured how often each group is asked.

## Decision
- `partnerCheckReport` (MCP `partner_check_report`, owner/agent, read-only) classifies partner_check texts delivered in
  the last N days (default 30) into the eight groups by wording, joins the verifier registry (a group with a verifier is
  auto-checkable) and counts owner waits in the window.
- The once-per-episode partner wait reminder lists the wait's options as a one-tap answer.

## Not in this slice
Running a verifier and closing the check automatically; scheduled repeat reminders. They need a verifier per group first.

## Update (RT-1048, scheduled reminders)
The reminder now repeats every 24 hours, at most 3 per wait episode (`MAX_REMINDERS`), each with the one-tap options. The
verifier run at deliver (ADR 0127, 0139) already removes auto-checkable steps from a partner_check.
