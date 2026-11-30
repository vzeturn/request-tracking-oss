# 0166 Compare mode: one brief on 2-3 model variants, the best kept (Orca F4)

Status: accepted (off by default) · 2026-11-29 · RT-1538 (spec docs/superpowers/specs/2026-11-28-orca-inspired-improvements-design.md, F4)

## Context

Which model and effort a slice really needs is judged today from single runs (model-value ledger, model router
RT-1526). Orca runs one prompt on several agents side by side. Doing that on every request would multiply AI cost, an
anti-goal of the spec; doing it on a few chosen requests gives head-to-head evidence for the ledger.

## Decision

1. Runtime setting `orca_f4_enabled`, default off (no row), with an expiry:
   `{"enabled": true, "until": "<ISO>", "daily_cap": 1, "requests": {"RT-1538": ["opus/high", "sonnet/medium"]}}`.
   Unreadable JSON, `enabled` not true or a past `until` read as off. Only the owner or the hub AI writes it, so a
   request (a risk-floor one included) is compared only when one of them asked. Variants: 2-3 distinct
   `sonnet|opus` / `low|medium|high|xhigh` pairs; anything else is ignored with a log line.
2. Hub (`src/services/compareRun.ts`): while on, `list_requests` gives staff a `compare` hint on each opted-in
   request. MCP `report_compare` ranks a finished run by the rubric (tests green, then smallest diff, then lowest
   cost, then time, then name; a green run that changed nothing ranks after one that did; a failed or timed-out
   variant ranks last and never blocks) and returns the table and the ledger row. It writes nothing on the hub, and
   it answers after the flag expired so no outcome is lost.
3. iMac watcher (`agent/compare.py`, hooks in `agent/rt_watcher.py`): on the request's first start, with a hint and
   a free slot (one compare a UTC day by default, a request never twice), one git worktree and branch
   (`compare/rt-NNNN-i`) per variant from origin HEAD, each session started with the same brief plus the compare
   rules (no RT writes, commit on the branch, write `.rt-compare.json` with the test result). The run finishes when
   every variant reported or after `RT_WATCH_COMPARE_TIMEOUT` (default 3 h); then `report_compare`, an internal
   comment with the table and the winner's branch, one row appended to the model-value ledger
   (`RT_WATCH_MODEL_LEDGER`, default ~/.claude/docs/model-value-ledger.md) and the losers' worktrees and branches
   removed. The request then starts normally; its lead session continues from the winner's branch and delivers.
   The watcher also sends `baseline`, the variant its current routing would have run (`worker_run`: model router,
   else tier); `report_compare` answers `win` and the ledger row ends with `routing pick <variant>; F4 win: yes|no|n/a`
   (n/a: the pick was not among the variants or a cost was not reported).
4. `daily_cap` (1-3) stays 1 until the ledger shows a win (below).

## Removal condition (spec success measure)

Two weeks after the flag first turns on, re-measure with the RT-1534 method. A **win** is a ledger compare row whose
winner is green and cheaper than the variant the current routing would have used (model router or watcher tier), at
no more review defects. `python3 agent/compare.py` prints `{"compares": N, "wins": K}` from the ledger (rows marked
`F4 win: yes`); the reviewer still checks the winning run had no more review defects. With at least one documented
win, F4 stays (and `daily_cap` may rise). With none, F4 is removed: delete `src/services/compareRun.ts`, `src/mcp/compareTools.ts`, `agent/compare.py`, their tests, the
hooks in `agent/rt_watcher.py` and `src/mcp/tools.ts`, and the `orca_f4_enabled` row.

## Consequences

- Flag off (the default): no hint, the watcher creates no compare state and starts one session as before.
- A compare costs 2-3 sessions; the watcher's capacity counts it as one start (accepted for one run a day).
- Variants get no Orca F6 port block (F6 allocates one per request); parallel variants that start servers may need
  F6 per-variant slots before `daily_cap` rises.
