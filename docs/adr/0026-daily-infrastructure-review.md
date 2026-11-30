# ADR 0026 — Daily infrastructure review files upgrade requests

Date: 2026-11-18 · Status: accepted · Request: RT-0160

## Context

The projects run on Fly machines sized small to keep costs low. When load grows, a machine runs out of memory and is
killed (OOM) or its disk fills, and the service stops before anyone notices. On the day this was written the Check-In
database had just been killed for lack of memory, ran at 98% memory and showed heavy memory stalls. The owner asked that
the hub look at the infrastructure every day and raise a request in time, so upgrades happen before a kill.

## Decision

- The hub's cron runs a review once per Vietnam day from 07:00 (`src/services/infra.ts`). It reads Fly's hosted
  Prometheus for each Fly organisation with a **read-only** org token (`FLY_METRICS_TOKENS`, JSON of org slug to
  token); figures are the worst instance of each app over 24 hours (`src/services/infraMetrics.ts`).
- Fixed limits, no AI spent: OOM kill in 24 h or disk ≥ 90% is critical; OOM in 7 days, disk ≥ 80%, disk full within
  ~14 days on the 7-day trend, memory peak ≥ 90%, memory stall ≥ 0.5% of the time, or 5-minute load p95 ≥ 1.5× the
  CPUs is a warning.
- Apps are tied to projects in table `infra_apps` (app, Fly org, project, role); the role gives plain wording
  (application server, database, backup, demo) so the partner-facing request carries no internal app names, which go
  in an internal comment for the working session.
- A project with findings gets **one** request ("Đánh giá và nâng cấp hạ tầng …"), type change, urgent when critical
  else high, recorded as approved under the owner's standing instruction, so the watcher hands it to the project's
  session at once. While it is open each later day adds a comment with that day's figures instead of a new request;
  once closed, the next finding opens a new one. The acceptance criteria require the owner to agree any monthly cost
  increase before it is applied, keeping money decisions with the owner.
- The owner gets one Discord message per day only when something is found (a mention when critical). A refused token
  is reported once that day; other failures retry on the next 5-minute run.

## Consequences

- Kills and full disks are caught within a day, usually days ahead through the memory, stall and disk-trend warnings.
- Clean days are silent and cost nothing; no request clutter, one request per project per incident.
- New Fly apps must be added to `infra_apps`; apps with warnings that are not mapped are named in the owner's private
  channel so the mapping gets done.
- Cloudflare Workers/D1 limits are not covered yet; they fail differently (request errors, not kills).
