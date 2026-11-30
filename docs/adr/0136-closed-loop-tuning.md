# ADR 0136: Closed-loop tuning: knob changes are experiments that revert themselves

- Status: accepted (2026-11-25, RT-1049, dispatch 5-star phase 5)

## Context

The dispatch knobs (batch size, silence minutes, fires/hour, queue threshold, bandit exploration, account caps) were set by hand
from a feeling: no baseline, no A/B, no way back except remembering the old number. Phases 1-3 added the levers, RT-1043 the
outcome ledger and RT-1045 the bandit. What was missing is the loop that closes them.

## Decision

1. **A change of a tunable knob is an experiment** (`tuning_experiments`, migration 0123). `set_dispatch_tuning` on
   `batch_effort_minutes`, `batch_silent_minutes`, `fires_per_hour`, `min_queue_to_wake`, `session_idle_minutes`,
   `session_max_batches`, `reserve_pct`, `priority_age_boost_minutes`, `risk_threshold_pct`, and `set_account_config`
   `sessions`/`fires` (knob `account:<n>:sessions|fires`), still apply at once, but the hub records the value it replaced,
   the bounds (hard range for the owner/iMac AI, the knob's safe band for the cron), an expiry (`experiment_hours`, 1-168,
   default 24; a capped account's `cap_until` when given) and the baseline metrics of the same-length (at least 24 h) period before.
   A value outside the range is refused and nothing changes. A plain reset (`null`) cancels the knob's experiment.
2. **Target metrics** (`tuningMetrics.ts`, from `dispatch_outcomes` and `requests`): empty-session share, measured cost per
   first-accepted request, rework share of deliveries, p90 hours from approval to delivery.
3. **Revert** (`evaluateExperiments`, cron job `tuning_eval`, runs every tick, not pausable): with at least 5 settled
   hand-overs since the start, a metric worse than the baseline by more than the guard (empty +5 points, rework +5 points,
   cost +25 %, p90 +25 %) puts the old value back and writes a `reverted` journal row with the reasons. At the expiry: not worse =
   `kept`; no evidence = reverted for a cron trial, kept for the owner's own change (nothing measured against it). A value
   someone changed by hand during the trial is never overwritten (`superseded`). A new trial on the same knob keeps the first
   trial's old value as the one to return to, so a revert always lands on a value settled before any trial.
4. **Proposals** (`tuningProposer.ts`, cron job `tuning_propose`, pausable with the emergency stop; `set_autotune` switches it
   off and can ask for one now): when nothing runs, 6 h after the last experiment ended, with at least 10 hand-overs in 7
   days, the metric furthest above its 5-star target (empty < 10 %, cost < $1, rework < 4 %, p90 < 8 h) picks the first
   move from a fixed table that has room inside the safe band and was not reverted in the same direction in the last 7 days.
   One experiment at a time so the cause of a change is known. Every proposal, start, keep, revert and supersede is a row of
   `tuning_log` (MCP `get_tuning_experiments`, `GET /api/metrics/tuning`).
5. **Weekly self-assessment** (`dispatchScorecard.ts`, cron job `dispatch_scorecard`): once per ISO week the nine criteria
   are measured over the last complete week, stored in `dispatch_scorecards`, and posted to the owner's channel once (a failed post is retried next
   tick): empty sessions < 10 %, cost per first-accepted < $1, rework < 4 %, self-acceptance (deliveries closed by their own
   verification) >= 95 %, owner touches (requests with an owner action) <= 10, p90 lead time < 8 h, first-time acceptance >= 80 %,
   lost hand-overs < 5 %, no experiment past its expiry. Read with MCP `get_dispatch_scorecard` (stored weeks + the last week live) or
   `GET /api/metrics/dispatch-scorecard`. Stars = 1 + 4 x met / 9.

## Consequences

- Tunable knobs written outside these paths (direct settings edits) are not experiments; they only supersede a running one.
- Judging needs data: on a quiet week nothing is proposed (`thin data`) and cron trials expire back to the old value.
- The golden-set record was re-run (accountConfig and dispatchTuning are modules of the golden run).
