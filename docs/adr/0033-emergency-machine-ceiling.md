# ADR 0033 — Emergencies may use more of the machine, never more than 65%

Date: 2026-11-19 · Status: accepted · Amends ADR 0019

## Context
ADR 0019 let an emergency open a session however full the machine was. The owner asked (2026-11-19) for a higher
ceiling reserved for emergencies, set at 65% of what the iMac can carry so it keeps headroom. The iMac (i9-10850K,
20 threads, 64 GB) carries about 19 sessions or subagents that build at the same time.

## Decision
- **Watcher** (`capacity.admit`): a rank-0 request (priority `urgent`, or a `critical`/`blocker` bug) still skips the
  normal room, the urgent reserve and the load check. It now stops at `EMERGENCY_MAX_UNITS`, which is 65% of
  `MACHINE_UNITS` (38, so 25 units). The weekly ceiling still applies. Both values can be overridden by environment.
- **Subagents:** the hand-off to an emergency session (`capacity.emergency_text`) allows up to 12 subagents
  machine-wide; the normal ceiling is 6. Before going past 6, the session checks that load is below 14 and that swap
  is not growing. It drops back to 6 once the incident is handled. The global orchestration rules say the same.
- `rank_of` and `units_of` move to `capacity.py` with the other pure intake rules.

## Consequences
An emergency can no longer push the machine to swap and slow every other session, the emergency's own included.
Past 25 units, an emergency waits one round (about 2 minutes) for a session to close.
