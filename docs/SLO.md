# Service level objectives

Measured by the Worker itself (`src/services/slo.ts`) into the D1 table `slo_minutes`, one row per UTC minute.

## SLIs and objectives (30 days)

| SLI | Objective |
|---|---|
| Availability: share of `/api/*` and `/mcp*` responses that are not 5xx | 99.5 % |
| Latency: share of `/api/*` responses faster than 1000 ms | 95 % |

Other paths (static assets, `/healthz`, Discord) are not counted. Client errors (4xx) are not failures.

## Error budget

Availability allows 0.5 % bad responses: about 3.6 hours of full outage per 30 days, or 1 bad response in 200.
Burn rate = observed error ratio / 0.005. A burn rate of 1 spends exactly the whole budget in 30 days; 14.4 spends 2 % of it in one hour.

## Burn-rate alerts

Evaluated every 5 minutes by the cron job `slo`. A policy fires only when both windows exceed its burn rate (the short window stops an alert after the problem is over).

| Policy | Burn rate | Long window | Short window | Goes to |
|---|---|---|---|---|
| page | 14.4x | 60 min | 5 min | structured `owner_notice` log with `call: true` (ADR 0116) |
| ticket | 6x | 360 min | 30 min | structured `owner_notice` log, `call: false` |

A policy is skipped when its long window holds fewer than 20 requests (`MIN_REQUESTS`): one failure among a handful of requests is noise, not a burn.
Each policy alerts at most once per hour (setting `slo_alert_<policy>`). The latency SLI is recorded (`slow` column) and reviewed by hand; it has no alert yet.

## Reading the table

`SELECT minute, total, errors, slow FROM slo_minutes ORDER BY minute DESC LIMIT 60;`
Error ratio = `SUM(errors) / SUM(total)` over a window; slow ratio likewise with `slow`. Rows older than 31 days are pruned by the cron job.

## Correlation id

Every request carries `X-Request-Id` (a valid incoming one, else `cf-ray`, else a UUID), echoed in the response and added as `request_id` to every log line of that request. Cron runs use `cron-<iso time>`.

## Per-project SLO and weekly error budget (RT-1167, ADR 0143)

Every active project has targets in `project_slo` (default availability 99.5 %, p95 1500 ms, error rate 1 %), measured by the 5-minute cron job `project_slo` (synthetic probes) and the log sweep (`slo_samples`). The budget is counted per UTC week; a spent budget holds the project's approved feature, change, ui and integration requests out of dispatch and files one reliability bug. Console: Metrics, tab SLO. MCP: `get_project_slo`, `set_project_slo`, `simulate_slo_breach`. Details in ADR 0143.
