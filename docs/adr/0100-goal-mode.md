# ADR 0100: goal mode — measurable goals that plan, measure and stop themselves

Status: accepted (RT-0520, 2026-11-21). Builds on ADR 0035 (AI budget), ADR 0064 (model routing), ADR 0098 (value model)
and the autonomy board (RT-0505).

## Context
Requests say what to build; nothing in RT says what result the owner wants and keeps working towards it. The owner asked
for goals next to requests: a measurable metric of one project, a target, a deadline and an AI budget (for example "halve
Harbor sync errors in 30 days"). A weekly planner proposes child requests with a reason; the metric is measured every
day; the goal stops itself when reached, past its deadline or out of budget, and says so. Acceptance: create, edit and
close a goal on the UI and over MCP; children linked with a reason; a daily measurement and a progress line; self-stop
with a notification; extra AI cost at most $3 a week.

## Decision
- **Tables** (migration 0094): `goals`, `goal_samples (goal_id, day, value)` with one row per Vietnam day, and
  `goal_requests (goal_id, request_id, reason)` linking children. `requests` is not altered. The AI usage kind `goal`
  already exists (migration 0093) and counts as optional work under the hub-wide budget.
- **Metric whitelist, no free SQL** (`src/services/goalMetrics.ts`), all scoped to the goal's project: `open_incidents`
  (RT-0505 definition: a bug of high/urgent priority or critical/blocker severity, not closed), `open_bugs`,
  `active_alerts_7d` (`alert_incidents.last_at` in the last 7 days), and from `autonomyMetrics()` (unchanged) `reopen_rate`,
  `mttr_hours`, `lead_time_hours`, `self_accept_rate`, `ai_cost_per_done_vnd` for the current ISO week, or the last one
  while the current week has no figure. A metric with nothing to measure is stored as null, never as zero.
- **Daily measurement** (`goal_measure`, `src/services/goalRuns.ts`): no model call, not pausable (measurement, like the AI
  audit). Once per Vietnam day (setting `goal_measure_done_on`, at most 50 goals per tick) each open goal gets today's
  sample (upsert), then stops: `reached` when the value meets the target in its direction (`down`: ≤, `up`: ≥),
  `budget_exhausted` when `spent_usd ≥ budget_usd`, `expired` the day after its deadline.
- **One notification per stop.** The stop is `UPDATE … WHERE status = 'open'`; only the run that changed the row announces.
  The owner's Discord channel first (the same `send` as the digest and SLO alerts), the owner's e-mail when Discord is off
  or fails; no channel at all means the stop is only shown in the UI (`notified_via = 'stored'`). A stop whose every
  configured channel failed is retried by later runs, at most 3 attempts, claimed by the attempt counter.
- **Weekly planner** (`goal_plan`, pausable like the other AI jobs): once per ISO week per goal (`last_planned_week`,
  claimed before the call), at most 5 goals per tick, on job kind `goals.plan` (strong tier, override `GOAL_MODEL`, routed
  by `routeModel` under `dailyBudget`). The goal title, the project knowledge and the open children's titles reach the
  model only inside `untrusted()` blocks with `UNTRUSTED_RULE`; the prompt is clipped to 16 000 characters. The answer is
  validated with zod: at most 3 proposals `{title, description, reason}`; an answer with more is refused as a whole.
  A goal with 6 open children gets no call.
- **Hard caps.** Hub-wide: before each call the spend of kind `goal` over the last 7 days plus the call's worst case (whole
  prompt and every output token at the model's prices, `planCallMaxUsd`, about $0.07 on Sonnet) must stay within
  `GOAL_WEEKLY_CAP_USD = 3`, otherwise planning stops for that tick without a call. Per goal: no call once
  `spent_usd ≥ budget_usd` (the goal stops as `budget_exhausted`); each call's cost is added to `spent_usd`, and the call
  that reaches the budget stops the goal after its proposals are filed. A goal can overrun its own budget by at most one
  call's cost.
- **Children** are filed through `createRequest` as AI proposals (`origin 'ai_self'`, actor "Trợ lý AI (mục tiêu)") with
  the goal and the reason written into the description, skipped when the title matches an open request of the project
  (normalised title or similarity ≥ 0.8). Approval `owner` sets `owner_hold`, so only the owner approves (RT-0581);
  approval `policy` leaves the request to the pre-review and the project's auto-approval policy, so a project without one
  still waits for the owner.
- **Access.** Web `/api/goals` (list, get, create, PATCH, close) and MCP `list_goals`, `create_goal`, `update_goal`,
  `close_goal`: the owner and the agent only; partners, viewers and capture sessions get 403. Input is validated with zod
  (strict: unknown fields are refused). A reached or closed goal is final; an edit that removes the reason a goal stopped
  (a larger budget, a later deadline) opens it again and its next stop is announced again.
- **UI**: Chỉ số → Mục tiêu (owner only), a card per goal with status, metric, current/target/baseline, deadline, budget
  spent/total, a dashed target line against an inline SVG line of daily samples, and the children with their reasons.

## Consequences
- The planner can file at most 3 requests per goal per week; with `owner` approval they always wait for the owner.
- A new metric is code plus a label in two places (server and web), with no table rebuild (the metric has no CHECK).
- Measurement uses the autonomy board's week windows, so a rate moves weekly, not daily; counts move daily.
- The golden-set fingerprint changes (src/ai/models.ts, src/env.ts), so `pnpm eval:golden` must pass before shipping.

## Amendment (RT-0728)
- `active_alerts_7d` counts only active rows: `last_at` in the last 7 days and not closed by the alert quiet window
  (72 h after its request closed, 12 days while it is open) or folded onto the row of the same cause (ADR 0070
  amendment RT-0728).
