# ADR 0022 — Several machines share the queue, each with its own AI plan

Date: 2026-11-18 · Status: accepted

## Context
One iMac with one Claude plan runs every session. When many requests are approved at once, the plan's weekly
allowance and the machine's load hold work back (ADR 0008). The owner wants more machines, each with its own plan,
splitting the work. Cost compared per month (2026-11-18): a Mac mini M4 (16 GB, depreciated over 36 months, power and
network) is about 590.000 đ (≈ 22 USD); a Fly machine able to run Claude Code sessions always on costs 127–208 USD,
or 50–85 USD with auto-stop, and is Linux only (no Remote Control app view, no Keychain-held sign-in). The owner chose
the Mac mini. The plan subscription is the same either way.

## Decision
- **Each machine runs the same watcher** (`agent/`, launchd) under its own Claude sign-in and plan. It names itself
  with `RT_MACHINE` (default: short host name) and `RT_MACHINE_NAME`. Checkouts may live elsewhere than the project's
  `repo_path`: `~/.config/rt-watcher/repos.json` maps project id → path on that machine.
- **Check-in per machine** (`watcher_checkin` with `machine`, `name`, `free_units`, `weekly_pct`, `projects`): table
  `machines` keeps one row each; the reply lists the live machines (seen within 3 minutes). A watcher without
  `machine` still writes the old shared heartbeat.
- **Claims** (`claim_work`, columns `requests.claimed_by`, `claim_until`): before a hand-off the watcher claims the
  request for 120 minutes; it renews its own leases while they are worked. Another machine skips a request whose lease
  runs. A request nobody holds is refused to a machine when another live machine that has the project has at least 2
  more free units: that machine takes it on its next round. The claim is one conditional UPDATE, so two machines
  cannot both win.
- A machine without a project's checkout leaves the request to a live machine that has it, instead of reporting
  "no repository".
- **Alerts per machine**: when one machine stops checking in for 10 minutes the owner is called once, naming it and
  saying whether other machines still take work; one message when it returns. The morning digest lists every machine.
- Capacity stays per machine (ADR 0008): each watcher weighs only its own plan and sessions.

## Consequences
- Adding a machine needs no server change: install, sign in, clone, run `agent/install.sh` (docs/MULTI_MACHINE.md).
- A machine that dies holds its requests until the lease ends (at most 2 hours), then another machine takes them.
- Owner sessions opened by hand on one machine are not claimed; the watcher on another machine may still nudge the
  same request after its lease logic — open such work on the machine that holds it (shown in `list_requests`).
