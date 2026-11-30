# ADR 0008 — The watcher takes on work by the week's allowance, not by a fixed number of sessions

Date: 2026-11-17 · Status: accepted · Replaces the five-session limit of 1.6.1

## Context

Every session runs on one subscription with a weekly allowance and a five-hour one. A fixed limit of five
sessions says nothing about either: five hard requests on Monday and Tuesday can spend the week, and an urgent
request on Friday then has nowhere to run. The owner asked for the judgement an experienced lead would make:
look at the workload and at what is left of the week, and keep room for what is urgent.

## Decision

- **A real reading.** Claude Code passes the allowance (`rate_limits`) to the status line. The status line script
  saves the last reading with its time and reset time to `~/.claude/rate-limits.json`; the watcher reads that file.
- **An estimate in between.** The watcher keeps a ledger of what it handed out (units: simple 1, standard 2,
  hard 3, a message to an open session 1). Work handed out since the last reading is added at `RT_WATCH_UNIT_PCT`
  (1.5) points per unit; with no reading at all the ledger alone is used and the figure is marked as estimated (`~`).
- **Pace line with a ceiling per priority** (`agent/capacity.py`). Pace is the share of the week that has passed.
  Urgent work (or severity critical/blocker) is taken until 97% used; high until 30 points ahead of pace (max
  92%); normal until 15 points ahead (max 82%); low only while on pace (max 70%). Work already begun (continue,
  resume, delivery check) counts one step more pressing than a new start. Under 10% used nothing waits.
- **Five-hour window.** From 75% used only high and urgent work goes out, from 90% only urgent.
- **Room for sessions in units, not a count.** `RT_WATCH_MAX_UNITS` (10) when on pace, shrinking to 40% of that
  at 24 points ahead and halved when the machine's load exceeds 1.5 per core (above 2.5 only urgent work opens a session). `RT_WATCH_URGENT_RESERVE` (3)
  units are for urgent work only. One session can always open when none is.
- A request that waits gets no marker and is weighed again every round; each wait is logged as
  `intake_deferred` with its reason. The watcher's check-in note carries the standing
  ("tuần 14% (nhịp 16%) · phiên 4/10 · hoãn 2").

## Consequences

- The reading is refreshed only while some interactive session draws a status line; overnight the estimate
  carries the figure. The unit cost is a guess to be corrected from the log (reading before/after a known batch).
- Usage outside the watcher (the owner's own sessions) is seen only through the reading.
- Nothing is refused for good: a low-priority request late in a heavy week waits until the weekly reset.

## Amendment 2026-11-20: allowance gate off by default

The owner asked to stop holding work back on the plan allowance. `capacity.QUOTA_GATE` is now off unless
`RT_WATCH_QUOTA_GATE=1`: the weekly pace line, the per-rank ceilings and the five-hour narrowing no longer defer
intake, and the session room is no longer shrunk when the week runs ahead of pace. What still limits intake is the
machine: the session room (`RT_WATCH_MAX_UNITS`, urgent reserve), the load per core and the emergency ceiling
(ADR 0033). If the plan itself runs out, sessions fail at the API and the request is retried like any other failure.
