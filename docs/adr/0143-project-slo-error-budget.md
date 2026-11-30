# 0143 Per-project SLO and weekly error budget (RT-1167)

## Context
`docs/SLO.md` covers the hub's own SLO only. The owner wants every active project to have objectives, a measured week and a consequence when it keeps failing.

## Decision
- **Objectives** (table `project_slo`, defaults, changed with `set_project_slo`): availability 99.5 %, p95 latency 1500 ms, error rate 1 %.
- **Measuring**: the cron job `project_slo` (every 5 minutes) GETs each project's registered synthetic probes (`synthetic_probes`), else the front page of its Fly app (`infra_apps`, role app; any answer below 500 is up). One row per probe in `slo_samples`. The log sweep adds one `log` row per app read (lines, error lines). Error rate comes from the logs when at least 20 lines were read, else from probe failures.
- **Budget**: per UTC week (Monday 00:00). Spent share = max of availability (bad share / allowed), latency (slow share / 5 %) and error rate (rate / target). Fewer than 12 probes in the week spend nothing. 100 % = exhausted, 50 % = warn.
- **Consequence**: on exhaustion `slo_blocks` gets a row and one `bug` request (origin key `slo:<project>:<week>`) is filed. `cloudDispatch.candidates` skips approved `feature/change/ui/integration` requests of a held project (`SLO_ALLOWS`). Bugs, data, reports, questions, unblockers and the reliability request itself still flow; work already in progress is not interrupted. The hold lifts by itself when the budget reads healthy again (typically the next week).
- **Drill**: `simulate_slo_breach` (MCP) and the console button inject failed probes (`simulated = 1`), read the state, count the requests the dispatcher would hold, then delete every simulated row and hold. It never touches a real hold and files nothing.
- **Console**: Metrics, tab SLO (owner): targets, 7-day figures, budget spent this week, state, reliability request.

## Consequences
Probes use up to 40 subrequests per cron run. A project with neither probe nor Fly app shows "no data" and is never held.
