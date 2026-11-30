# ADR 0098: value per request and a self-written weekly report

Status: accepted (RT-0524, 2026-11-21). Builds on ADR 0035 (AI budget), ADR 0064 (model routing) and the autonomy board (RT-0505).

## Context
RT shows what work costs (work logs, cost rollup, AI usage) but not what it brought. The owner and the partners asked for
the value of each request next to its cost (time saved, incidents avoided, revenue protected) by a transparent model,
and for a weekly report the hub writes and sends itself, with cost, value and autonomy indicators. Acceptance: every
closed request has a value estimate with its calculation shown; the report is sent by itself with cost, value and reopen
rate; no customer personal data in it.

## Decision
- **Deterministic model, no AI** (`src/services/valueModel.ts`, `VALUE_MODEL_VERSION = 1`). Inputs are only stored request
  fields: status, type, priority, severity, `estimate_hours`, created/delivered/closed times and the number of reopens.
  One exported constant table (`VALUE_CONSTANTS`, mirrored in docs/METRICS.md):
  - `default_hours` by type: bug 3, change 2, feature 6, ui 3, report 2, integration 8, data 2, question 0.5;
  - `automation_share` 0.6; `reopen_penalty` 0.25 per reopen, at most 2;
  - `incident_weight` 1 (bug with priority high/urgent or severity critical/blocker), `bug_weight` 0.3;
  - `revenue_at_risk_vnd` per incident: low 300.000, normal 1.000.000, high 5.000.000, urgent 10.000.000 (blocker counts
    as urgent, critical at least as high);
  - `fast_fix_hours` 24, `decay_hours` 168, `floor_share` 0.25 for how much of that risk a fix still protects.
  Rejected and cancelled requests get 0 with the reason written. The figures are point estimates, labelled "ước lượng".
- **Stored per request** in `request_value` (migration 0093) with `method`, the calculation written out in Vietnamese with
  every number used. Written right after the closing action (workflow hook), dropped on reopen, and repaired every cron
  run by an idempotent sweep (backfill of already-closed requests, newer model version, re-close).
- **Weekly report** (`src/services/weeklyReport.ts`, table `weekly_reports`): from Monday 08:00 Vietnam time, one report per
  ISO week for the owner (all projects) and one per partner organisation (its projects only). Every number is computed
  in code and rendered by code as a table. The AI (cheap tier, job `weeklyReport`, usage kind `report`, hub budget)
  writes only the narrative, which is rejected if it contains any digit or `@`; the template text replaces it then and
  whenever there is no key or budget. Idempotent per (week, audience); a failed send is retried at most 3 times.
- **Delivery** through existing channels: owner Discord channel (e-mail to `OWNER_EMAILS` without Discord), partners by
  e-mail; every report stays readable on Chỉ số → Giá trị and `GET /api/metrics/weekly-reports`.
- **No personal data**: only request codes and titles passed through `maskPii` (e-mails, phone numbers, long digit runs,
  the request's tenant and requester names); never descriptions, comments, requester or tenant fields. A partner
  organisation not billed through RT gets no cost figures, as on the cost page.

## Consequences
- The constants are a model, not a measurement: changing one means raising `VALUE_MODEL_VERSION`, which recomputes every
  stored value on the next sweep, and recording the change here and in docs/METRICS.md.
- A narrative without digits is less vivid, but no number in the report can come from the model.
- The report is not paused by the autonomy pause (it acts on nothing); its AI cost is visible as kind `report` on the AI
  metrics page.
