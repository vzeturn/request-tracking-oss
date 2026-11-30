# ADR 0066: Coding-session AI is measured per 8-hour slot and shown beside the logged cost

Date: 2026-11-21 · Status: accepted · Request: RT-0391

## Context
PR #219 (migration 0063, `src/services/costRollup.ts`) made the hub roll costs up itself every 8 hours (00:00, 08:00,
16:00 Vietnam time) from `work_logs`, kept a stored 00:00 figure per organisation, and let the owner see every
organisation's cost while invoices stay pinned to `BILLED_ORG`. One cost still lived only on the iMac: the AI that Claude
Code sessions use, which the SR Cost Calculator measured from transcripts. Without it the hub cannot replace the
calculator. Sessions also log `ai` work logs on requests, so adding a second AI figure to the logged total would count
the same work twice.

## Decision
- New door `POST /api/ingest/ai-usage` (bearer `RT_INGEST_TOKEN`, as the statement door). A record is one session's
  token totals for one Vietnam day, one 8-hour slot (0, 8 or 16: the hour it starts) and one model. Its key is
  (session_id, day, slot, model), so a re-push replaces the row and one session pushed from two machines counts once;
  `machine` is information only. The hub prices the tokens with its own price list (`src/ai/usage.ts`, API price with
  cache rates), so a client cannot send a price. `agent/ai_usage_push.py` pushes from the watcher hourly, or by hand in
  a cloud session.
- The 8-hour rollup also computes the month's measured AI as of the start of its window, counting only slots that ended
  by then. The owner's rule (2026-11-18) prices it: list price × max(plan share, minimum factor), never above list price,
  capped per project and month at one Ultra plan. Plan share is the plan price divided by the month's total list price.
  The minimum factor and plan cap come from the latest statement's `assumptions.ai_min_list_factor` /
  `ai_plan_cap_usd`, else the settings `cost_ai_min_list_factor` / `cost_ai_plan_cap_usd`, else 0.3 and 200 USD. The
  USD→VND rate (card fee folded in) comes from the statement's `usd_vnd`, else the setting `cost_usd_vnd`. Without a rate
  nothing is priced and the run says so. The run's `sources` name every value that came from a default.
- The figure is stored in its own column `cost_runs.ai_measured_vnd` and in `sources`, and never added to `logged_vnd`.
  The cost page shows it beside the logged cost: every organisation for the owner, with the run's time and sources, and
  a partner's own organisation only. It is not billed yet: the owner decides later whether it replaces the `ai` work logs.
- Master's rollup runs once per window (settings lock plus `ON CONFLICT (slot) DO NOTHING`) and cannot be re-run, so the
  inputs of a run need not be kept for a re-run.

## Consequences
- AI of coding sessions reaches the hub only from a machine or session that has `RT_INGEST_TOKEN` and pushes.
- A push for a slot that ended before a window but arrived after the run lands in the next window's figure.
- Owner-attended time is not measured or billed here; labor stays what is logged (ADR 0034).
