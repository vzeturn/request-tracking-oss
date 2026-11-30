# 0129. Quality risk score per project steers reviewer, live check and batch size

Status: accepted (RT-1046, orchestration roadmap 5-star, phase 2b, item H3)

## Context
The rework rate was 9.8% in W48 and rising, concentrated in a few projects (store-pos, ad-manager, acme-checkin, spa-membership).
Review, evidence and batch rules were the same for every project, whatever its recent record.

## Decision
- Score of a project = share of the requests delivered in the last 14 days that came back: reopened after the delivery
  (`events` kind `action:reopen` after `action:deliver`) or with a failed review round (`request_reviews`). Computed on the
  production database by `src/services/projectRisk.ts`, read over MCP with `project_quality_risk` (staff).
- At or over `risk_threshold_pct` (default 15, setting `dispatch_tuning`, runtime) and with at least `risk_min_deliveries`
  (default 3) deliveries, the project is `elevated`:
  1. its reviewer is Opus (`withRiskReviewer` in `routeAndRecord` and `routesOf`; a stronger reviewer is kept);
  2. `deliver` is refused unless `verification` names a live check (an https address or "e2e"/"probe") and says what was seen;
     the refusal tells how to fix it (`riskDeliverGap`, next to `cloudDeliverGap`);
  3. batches are capped: `risk_batch_size` requests (default 1) and `risk_session_batches` batches per session (default 2).
- It returns to `normal` when the score is under `risk_clear_pct` (default 5). Between the two the level stays (hysteresis).
- Every change of level is a row of `project_risk_events` (from, to, score, reason in Vietnamese) and a `project_risk_changed` log line.
- The level is refreshed when a batch is dispatched for the project, when a delivery of it is checked, and when the tool is read.

## Consequences
- The data source is the event history today; when the outcome ledger of RT-1043 exists, `measure()` switches to it.
- A project with fewer than `risk_min_deliveries` deliveries cannot be raised by one bad request, and is cleared only with enough deliveries under the clear line, or with none at all in the window.
- Scope: the live-check refusal applies to cloud-pass deliveries (`src/mcp/cloud.ts`); the iMac and REST deliver paths are owner-supervised and unchanged.
- `BATCH_SIZE` is 1 since 2026-11-23, so the batch cap bites only when that constant is raised; the session cap works now.
