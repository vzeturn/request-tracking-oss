# ADR 0130: Autonomous-testing board (verification_metrics)

- Status: accepted (2026-11-24, RT-1050 slice G). Builds on ADR 0124, 0126 and 0127.

## Decision

`verification_metrics` (MCP, owner/agent, read-only) reports over the last N days (default 30):

- `self_checkable_pct`: share of delivered partner_checks whose group has a registered verifier (from `partner_check_report`).
- `closed_without_person_pct`: share of deliveries that carried no partner_check at all.
- `escaped_defects`: reopen events by a person on requests delivered before the event.
- Percentages are `null` when the denominator is 0, never 0.

## Not in this slice

Slices D (acceptance criteria to runnable checks), E (UI vision check) and F (post-release monitoring) remain.
