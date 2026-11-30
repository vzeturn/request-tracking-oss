# ADR 0146: Repeated review failure escalates the approach, not the owner (RT-1048, H4 slice)

- Status: accepted (2026-11-26). Builds on ADR 0123.

## Context
`record_review` answered `park_for_owner` after `review_rounds_before_owner` failed rounds (default 3), so a
request whose review kept failing went to the owner although fixing code is within the AI's authority.

## Decision
- At `review_rounds_before_owner` failed rounds the answer carries `escalate` (change approach: smaller slices,
  opus/high implementer, fresh opus reviewer, record the decision). No owner wait.
- `park_for_owner` only at twice that many failed rounds (capped at 20): more AI spend on one request is a cost
  question, which the owner keeps.

## Not in this slice
Auto-running verifiers to close partner_check, scheduled partner reminders, stale-cron parking audit.
