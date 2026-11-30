# ADR 0131: Outcome ledger of the dispatch (RT-1043)

## Context
Routing was open loop: a request got a route (tier, model, effort, reviewer) and a session, and nothing recorded how the
hand-over ended. The 24/11 review found 32.5% of cloud sessions empty and 9.8% rework, with no data to steer by.

## Decision
- Table `dispatch_outcomes` (migration 0120): one row per hand-over, opened in `grant()` with the route, account, project and
  session kind; a new hand-over of the same request closes the earlier open row first.
- Settled by the session's own calls on its cloud pass: `deliver` -> `delivered`, `set_waiting` owner -> `waiting_owner`,
  other waits -> `parked`. Minutes, review rounds and failed rounds are read from `request_reviews` since the grant.
- Sweep `outcome_ledger` (cron, every run): an open row older than 5 h (above the 240-minute session cap) closes as `empty` when no event
  of the cloud pass (actor `AI (cloud)`) is on the request since the grant, else `returned`; a delivered row followed by an `action:reopen` event gets `rework = 1`; cost is
  refilled for rows of the last 14 days.
- Cost = list price (USD) of the measured sessions tied to the request (`ai_session_requests`), split evenly over the requests
  each session worked, from the row's grant until the next hand-over of the request. Usage arrives late (8-hour rollup), so cost fills in on later sweeps.
- Read over MCP with `get_outcome_ledger` (staff only): totals and groups by model, account, tier and project with delivered,
  empty and rework rates and cost per delivery, plus recent rows. This is the data source for the router to learn from
  (RT-1045) and for tuning experiments (RT-1049).

## Consequences
- Ledger writes never fail a dispatch or a delivery: errors are logged (`outcome_*_failed`) and swallowed at the call site
  only after logging.
- Session activity is read from the pass's actor name; a session that only calls tools which leave no event counts as `empty`.
