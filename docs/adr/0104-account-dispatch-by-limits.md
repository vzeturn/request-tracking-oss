# ADR 0104: the hub dispatches by each account's measured limits and mode

Status: accepted, slice 1 shipped (RT-0678, 2026-11-22). Builds on ADR 0102 (accounts), ADR 0103 (model routing).

## Context
Work was split by fixed lanes (organisations, dedicated projects). Pausing an account meant writing a
`standby_cooldown_*` setting by hand, which the usage-limit cooldown also writes. Limit readings exist
(`claude_accounts`) but only a machine's status line fills them: on 2026-11-22 accounts 1 and 2 held readings a day
old and accounts 3 and 4 had none, because a routine fire answer does not carry the weekly window.

## Decision
1. **Modes (slice 1, shipped).** Each account has a mode: `active` or `paused` (optional `until`, reason, who).
   Paused = no wake, no new batch for a session that asks again; the batch in hand finishes. Set with the MCP tool
   `set_account_mode` (owner, or the iMac AI on the owner's word), logged in `account_mode_log`, shown on the account
   view. Stored in `settings.account_mode_<name>`; an elapsed `until` counts as active.
2. **Measurement (slice 2).** Every reading carries a source (`statusline`, `fire_header`, `estimate`), an age and a
   confidence. Where no real reading exists the hub estimates usage from `cloud_effort` minutes and `work_routes`
   models, calibrated by the moments an account was refused for usage; an estimate is always shown as one.
3. **Planner (slice 3).** For each ready request the planner takes its route (tier/model) and a cost estimate from
   history, then picks the account with the most room in both the 5-hour and weekly windows, counting reset times:
   light work goes to an account about to reset, critical work keeps the account with the most room, non-urgent work
   waits when every account is near its gate. Project lanes become a soft preference. Policies (balanced, frugal,
   fast, end-of-week) are options with a safe default, set like modes.
4. **Display (slice 4).** The accounts page shows reading, source, age, mode and the latest dispatch decision with
   its reason.

## Consequences
Modes replace hand-written cooldown rows. A reserve mode (critical work only) comes with the planner, since it needs
the request's tier. Estimates can be wrong; the display says so and real readings always win.

## Amendment (RT-0699): session readings

A cloud session is the best sensor of its own account: after every finished request `lead.sh` pushes the real 5-hour and 7-day windows read from a nested `claude -p` `rate_limit_event` to `/api/ingest/claude-limits` with the dispatch token. The hub names the account and machine (`cloud-a<N>`) from the token. The newer-reading-wins guard is unchanged.

## Amendment (RT-0678): modes and deferral

- Modes: `active`, `paused` and `drain` (no new wake, no new batch; the running batch finishes), `reserve` (takes work only
  while an urgent/critical request waits, otherwise kept out of readyTargets and its sessions' batches). Set with MCP
  `account_mode`, logged in `account_mode_log`.
- Deferral: when nothing urgent waits and every ready account's used share is at least `DEFER_PCT` (85), `readyTargets`
  returns nothing, so non-urgent work waits for the next reset; urgent work and critical incidents always run.
- The account bar shows the mode and marks an estimated (not measured) reading. `usage_cap_*` stays on the initial guess
  until real readings from cloud sessions (RT-0699) have accumulated to calibrate against.

## RT-0706: silent accounts (owner 2026-11-22)

An account whose limits were not measured within 1 hour (`MEASURE_STALE_MS`), or never, is out of dispatch: `readyTargets`
skips it and `/mcp/dispatch` answers its sessions `idle`. The hub asks each such account to measure and report once per
hour (`MEASURE_PROBE_GAP_MS`, `measureProbe.ts`): it wakes the routine, and lead.sh pushes the account's reading before it
asks for work, so the first fresh reading puts the account back. A pause still wins (a paused account is not asked); a
cool-down does not stop the ask, because an unanswered probe is what cools a silent account. The setting `measure_gate` =
`off` disables the rule (kill switch; tests run with it off). The account bar shows "im lặng" with the next ask time.

## Addendum (RT-0706, 2026-11-22): one routine prompt for all accounts
The four routines carry the same prompt (kept at `~/.config/rt/routine-prompt.txt`, no secret, no per-account text). The hub's routine fire includes the account's dispatch token as the message `text` (`RT_DISPATCH_TOKEN=<value>`), the session passes it to `lead.sh`. What an account takes (projects, lanes, mode, plan) stays on the hub (`ROUTINE_PROJECTS_<n>`, `ROUTINE_ORGS_<n>`, account modes). `lead.sh` leads the whole system: each ask names no project, so a session takes the next batch of any project of its lane and bootstraps each project once. Drop a routine's own cron schedule: a fire without the token ends at once.

## Addendum (RT-0867, 2026-11-23): priority order
Owner rule: use account 4, then 3, then 2; account 1 only once the others are near their limit. Policy `priority` (setting `dispatch_policy`) orders ready accounts by setting `dispatch_order` (default `4,3,2,1`), accounts at or above `DEFER_PCT` (85%) after those with room, and drops the last-listed account while any other ready account has room. Paused, silent or cooled accounts are not ready, so the fallback works when they are out. The order changes with the setting, no deploy.
