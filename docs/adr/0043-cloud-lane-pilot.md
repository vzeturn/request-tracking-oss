# 0043 — Cloud lane pilot for code-only requests (RT-0253)

Date: 2026-11-19 · Status: accepted (one-week pilot, ends 2026-11-26)

## Context

Every approved request opens an interactive Claude Code session on the iMac. The iMac (Intel, shared with Docker and
builds) is the bottleneck: CPU, memory and the number of open sessions. Claude cloud sessions (`claude --cloud`) run
on Anthropic's VMs (4 vCPU, 16 GB), count against the same plan allowance as local sessions and carry no separate VM
charge, so moving work there does not add cost. They clone the GitHub repository, but cannot reach user-scope MCP
servers (Request Tracking, ops channels), local secrets, OrbStack, SQL Server or the owner's signed-in browsers.

## Decision

The watcher gets a second lane (`agent/cloud_lane.py`):

- Cloud: a new request of a pilot project whose repository is on GitHub, rated simple/standard, not urgent, not
  data/integration work, and that Haiku rates `needs_imac = false` (only code and tests change).
- iMac: everything else, and every step after the code — review, merge, deploy, deliver, checks.

The cloud session cannot update the request, so the watcher speaks for it: `start_work`, then `set_waiting scheduled`
until a 3-hour deadline. Once a pull request titled `RT-xxxx: …` appears, the watcher comments its link and moves the
resume time to now; the next round hands the request to an iMac session ("resume"). No pull request by the deadline:
the scheduled resume hands it back anyway, with `claude --teleport <session>` to pull in partial work. Launch failure
falls back to the iMac in the same round.

The pilot is switched by `~/Library/Application Support/rt-watcher/cloud-lane.json` (`until`, `projects`); delete the
file to stop it. Spend is recorded in the watcher ledger with `via: "cloud"`; log events `lane`, `cloud_launched`,
`cloud_ended`, `cloud_failed` give the comparison after a week (requests per lane, PRs reaching merge without rework,
iMac load).

## Consequences

- No secrets enter the cloud; deploy approval rules are unchanged.
- A cloud request waits up to one extra watcher round after its PR before the iMac picks it up.
- Whether `--model/--effort` are honoured by `--cloud` is not yet verified; the plan meter in the weekly report will show.
