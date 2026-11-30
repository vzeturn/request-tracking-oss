# ADR 0112: Cloud cost routing and side-run accounting

Date: 2026-11-23 · Status: accepted · Request: RT-0861

## Context
The autonomy review (21–23/11, ~$1,565 at list prices across 4 accounts) showed two distortions:
- Each Haiku harness side call (title, summary: ~2 input / 4 output tokens, ~29k cache read) is written to its own
  transcript with its own session id. Pushed as is, one lead session looked like 30–60 "sessions", most of them "idle",
  so cost per session and idle rate were meaningless.
- Opus spend no longer comes from lead sessions (all routines run Sonnet since 23/11); it comes from subagents routed by
  `workRouting` (critical → Opus implementer + reviewer, hard → Sonnet implementer + Opus reviewer). Nothing would flag a
  routine switched back to Opus.

## Decision
- `agent/ai_usage_push.py` cloud mode folds Haiku-only sessions into the lead session of the VM (the session with the
  most non-Haiku output + cache reads/10). Totals are unchanged; a second non-Haiku session stays separate.
- `routine_metrics`: a session is a lead session when it used any non-Haiku model; Haiku-only sessions count as
  `side_runs`. Each window reports `idle_sessions` (lead sessions tied to no request), `cost_by_model`
  (opus/sonnet/haiku/fable/other), counts `done` as delivered, and a `cloud` total across accounts.
- Health check finding `cloud_lead_opus` (medium): a cloud session that used Opus and no Sonnet/Fable, over $1. Fix is to
  set the routine model back to Sonnet; Opus stays reserved for routed subagents.

## Consequences
Cost per delivered request becomes the pilot's yardstick (baseline 21–23/11 above), measured through `routine_metrics`.
Old rows already pushed with split side sessions are still counted correctly as `side_runs` by the metrics.
