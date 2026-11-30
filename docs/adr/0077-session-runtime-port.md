# ADR 0077: AI sessions start through a runtime port; watcher machines are the drilled fallback

Date: 2026-11-21 · Status: accepted · Request: RT-0508 · Related: ADR 0052, ADR 0072

## Context
Every cloud work session is started by waking a Claude Code routine with the beta header
`experimental-cc-routine-2026-04-01`. If that API changes or is withdrawn, no cloud session starts and every request the
cloud would take waits, because watcher machines leave cloud-capable work to the cloud (`cloudFirst`).

## Decision
- `src/services/sessionRuntime.ts` defines the port `SessionRuntime { name, wake, holdsMachines }`. `fireStandby` wakes
  sessions only through `activeRuntime()`; the routine adapter is the primary (push: the hub wakes, the session pulls its
  request from `/mcp/dispatch`).
- Fallback: `machineRuntime` (sessions on watcher machines, which pull work themselves). It has no `wake`: while it is
  active the hub wakes nothing and `cloudFirst` returns '' so machines claim what the cloud would keep. Requests that
  need the iMac stay iMac-only as before.
- Health (setting `runtime_health`): a refused wake (not 429, which is the account's usage limit and stays with
  `accountLanes`) or a network error is a failure, and so is a successful wake no session answers with a cloud pass within
  45 minutes. Two failures in a row switch to the fallback (`down_since`). While down, the routine is probed with one wake
  per hour; a cloud pass taken after the probe switches back.
- The 30-minute health check reports `runtime_primary_down` (high, so it escalates), `runtime_primary_failing` and
  `runtime_drill_failed` (medium).
- Weekly drill (cron `runtime_drill`, pausable): the hub files a tiny approved request with `requires_imac` and origin
  `ai_grant` (neither the cloud nor the ops agent takes it), and records in `runtime_drills` whether a machine session
  delivered it within 12 hours and how long it took.
- Measurement: `runtime_stats` counts session starts and outcomes per day and runtime; `runtime_status` (MCP, read only)
  returns the active runtime, health, 7-day success rates, the last drills and the measured list price of machine
  sessions (`ai_session_usage`). Routine sessions run on the subscription plan and push no usage, so their price is the
  plan, not a per-session figure.
- Claude Managed Agents is not built: it is a paid API (new spending needs the owner). It fits the port as one more push
  adapter.

## Consequences
- An outage of the routine API degrades to machine throughput (the iMac and any other watcher) instead of a stop; the
  owner hears of it through the high health finding.
- A machine that sleeps makes the drill fail; that is the point of the drill, and it shows as a medium finding.
- The drill costs one short machine session per week on the existing plan.
